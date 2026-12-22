import { createHash } from "node:crypto";
import { parseTerminalBatch, type TerminalOutcome } from "@pi/presence";
import { hasWitness, isNonce, LABEL, liveProcess, object, type Fields } from "./protocol.ts";
import { isFreshDeadline, MAX_NOTICES, NOTICES, NOTICE_TTL, type Notice, type NoticeKind } from "./notifications.ts";

export const MAX_COUNT = 1_000_000;
export const MAX_TERMINAL_MS = 60_000;
const MAX_LABEL_BYTES = 2048;
const WORK_FIELDS = ["running", "cancelling", "queued", "completed", "failed", "cancelled", "omitted"] as const;
export type Work = Record<(typeof WORK_FIELDS)[number], number>;
export type Progress = { completed: number; total: number };
export type Summary = { tokens?: number; costMicros?: number; contextPercent?: number; todo?: Progress; subagents?: Work };
export type SummaryState = "working" | "idle" | "blocked" | "input";
export type TokenMap = {
  summary: string;
  v2_progress: string | null;
  v2_attention: string | null;
  v2_interaction: string | null;
  v2_subagents: string | null;
  v2_terminals: string | null;
  v2_terminal_overflow: string | null;
  tokens: string | null;
  cost: string | null;
  context: string | null;
};
export type Projection = { todo?: Progress; tokens?: TokenMap; terminalUntil?: number; notices: Notice[] };

export function count(value: unknown, maximum = MAX_COUNT): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

export function progress(value: unknown): Progress | undefined {
  const data = object(value);
  if (!data || !count(data.total) || !count(data.completed, data.total)) return;
  return { completed: data.completed, total: data.total };
}

export function work(value: unknown): Work | undefined {
  const data = object(value);
  if (!data) return;
  const counts = {} as Work;
  for (const key of WORK_FIELDS) {
    const number = data[key];
    if (!count(number)) return;
    counts[key] = number;
  }
  return counts;
}

export function decimal(value: number | undefined): string | null {
  if (value === undefined) return null;
  return value.toFixed(6).replace(/\.?0+$/, "");
}

export function workToken(value: Work | undefined): string | null {
  return value ? WORK_FIELDS.map((key) => value[key]).join(",") : null;
}

/** Bounded, fixed-order grammar. Reserve the input/terminal suffix before adding optional segments. */
export function summaryText(state: SummaryState, progressToken: string | null, workCounts: Work | undefined,
  interaction: string | null, latest?: TerminalOutcome): string {
  if (state === "input" && !interaction) return "input";
  let suffix = "";
  if (state === "input" && interaction) suffix = ` · input ${interaction.slice("ask_user:".length)}`;
  if ((state === "idle" || state === "working") && latest) suffix = ` · terminal ${latest}`;
  let result: string = state;
  function append(segment: string) {
    const candidate = `${result} · ${segment}`;
    if (Buffer.byteLength(candidate + suffix) <= 80) result = candidate;
  }
  if (progressToken !== null) append(progressToken);
  if (workCounts?.running) append(`running ${workCounts.running}`);
  if (workCounts?.cancelling) append(`stopping ${workCounts.cancelling}`);
  if (workCounts?.queued) append(`queued ${workCounts.queued}`);
  return result + suffix;
}

export function encodeLabel(nonce: string, projection: Projection): string {
  return JSON.stringify({ v: 2, nonce, ...projection });
}

export function labelData(value: unknown): Fields | undefined {
  if (typeof value !== "string" || value.length > MAX_LABEL_BYTES || Buffer.byteLength(value) > MAX_LABEL_BYTES) return;
  try {
    const data = object(JSON.parse(value));
    if (data?.v === 2 && isNonce(data.nonce)) return data;
  } catch { /* Ignore a foreign or malformed label. */ }
}

const INTEGER = /^(?:0|[1-9][0-9]{0,6})$/;
const DECIMAL = /^(?:0|[1-9][0-9]{0,6})(?:\.[0-9]{0,5}[1-9])?$/;
function int(value: string): boolean { return INTEGER.test(value) && Number(value) <= MAX_COUNT; }
function numberToken(value: unknown, max: number): string | null {
  if (typeof value === "string" && value.length <= 14 && DECIMAL.test(value) && Number(value) <= max) return value;
  return null;
}
function progressToken(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 15) return null;
  const parts = value.split("/");
  if (parts.length === 2 && parts.every(int) && Number(parts[0]) <= Number(parts[1])) return value;
  return null;
}
function interactionToken(value: unknown): string | null {
  if (typeof value === "string" && value.length <= 16 && value.startsWith("ask_user:") && int(value.slice(9))) return value;
  return null;
}
function parseWork(value: unknown): Work | undefined {
  if (typeof value !== "string" || value.length > 55) return;
  const parts = value.split(",");
  if (parts.length !== WORK_FIELDS.length || !parts.every(int)) return;
  return Object.fromEntries(WORK_FIELDS.map((key, i) => [key, Number(parts[i])])) as Work;
}

function readTokens(value: unknown, terminalUntil: unknown, now: number): TokenMap | undefined {
  const data = object(value);
  if (!data || typeof data.summary !== "string" || data.summary.length > 80 || Buffer.byteLength(data.summary) > 80) return;
  const state = ["working", "idle", "blocked", "input"].find((s) => data.summary === s || (data.summary as string).startsWith(`${s} · `)) as SummaryState | undefined;
  if (!state) return;
  const progress = progressToken(data.v2_progress);
  const interaction = interactionToken(data.v2_interaction);
  if (interaction && state !== "input") return;
  const counts = parseWork(data.v2_subagents);
  const attention = typeof data.v2_attention === "string" && data.v2_attention.length <= 23
    && /^(input_required|blocked|failure):(new|retained)$/.test(data.v2_attention) ? data.v2_attention : null;
  const overflow = typeof data.v2_terminal_overflow === "string" && int(data.v2_terminal_overflow) ? Number(data.v2_terminal_overflow) : NaN;
  const batch = typeof data.v2_terminals === "string" && data.v2_terminals.length <= 80
    ? parseTerminalBatch(data.v2_terminals, overflow) : undefined;
  const latest = batch?.records.find((entry) => (data.summary as string).endsWith(` · terminal ${entry.outcome}`))?.outcome;
  if (data.summary !== summaryText(state, progress, counts, interaction, latest)) return;
  const terminalsFresh = !!batch?.records.length && isFreshDeadline(terminalUntil, now, MAX_TERMINAL_MS);
  return {
    summary: summaryText(state, progress, counts, interaction, terminalsFresh ? latest : undefined),
    v2_progress: progress,
    v2_attention: attention,
    v2_interaction: interaction,
    v2_subagents: workToken(counts),
    v2_terminals: terminalsFresh ? batch.value : null,
    v2_terminal_overflow: terminalsFresh ? String(batch.overflow) : null,
    tokens: numberToken(data.tokens, MAX_COUNT), cost: numberToken(data.cost, MAX_COUNT), context: numberToken(data.context, 100),
  };
}

/** The Core row's current native root + process-bound witness are required; labels alone are insufficient. */
export function freshPresence(value: unknown, now = Date.now()): { todo?: Progress; tokens?: TokenMap; notifications: Array<Notice & { key: string }> } | undefined {
  const row = liveProcess(value);
  if (!row) return;
  const data = labelData(object(row.labels)?.[LABEL]);
  if (!isNonce(data?.nonce) || !hasWitness(row, data.nonce)) return;
  const tokens = readTokens(data.tokens, data.terminalUntil, now);
  const notifications: Array<Notice & { key: string }> = [];
  let previous = 0;
  if (Array.isArray(data.notices) && data.notices.length > 0 && data.notices.length <= MAX_NOTICES) {
    // Export stable consumer dedupe keys, not the Core OSC witness ID or nonce.
    const epoch = createHash("sha256").update(`core-presence-notices:${data.nonce}`).digest("hex").slice(0, 24);
    for (const item of data.notices) {
      const entry = object(item);
      if (!entry || !count(entry.id, Number.MAX_SAFE_INTEGER) || entry.id <= previous
        || typeof entry.kind !== "string" || !Object.hasOwn(NOTICES, entry.kind)) continue;
      previous = entry.id;
      if (isFreshDeadline(entry.expiresAt, now, NOTICE_TTL)) {
        notifications.push({ id: entry.id, kind: entry.kind as NoticeKind, expiresAt: entry.expiresAt, key: `${epoch}:${entry.id}` });
      }
    }
  }
  return { tokens, todo: progress(data.todo), notifications };
}

/** Preserve the package CLI's original numeric view alongside the ten semantic tokens. */
export function numericSummary(tokens: TokenMap, todo?: Progress): Summary {
  const result: Summary = {};
  if (tokens.tokens !== null) result.tokens = Number(tokens.tokens);
  if (tokens.cost !== null) result.costMicros = Math.round(Number(tokens.cost) * 1_000_000);
  if (tokens.context !== null) result.contextPercent = Math.round(Number(tokens.context));
  if (todo) result.todo = todo;
  const counts = parseWork(tokens.v2_subagents);
  if (counts) result.subagents = counts;
  return result;
}
