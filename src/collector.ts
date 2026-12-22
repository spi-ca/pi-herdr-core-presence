import { types } from "node:util";
import { encodeTerminalBatch, type PresenceEventV2, type PresenceSource, type PresenceStateV2,
  type PresenceTerminalV2, type TerminalOutcome } from "@pi/presence";
import { NoticeHistory, settings, type Settings } from "./notifications.ts";
import { count, decimal, MAX_COUNT, numericSummary, progress, summaryText, work, workToken,
  type Progress, type Projection, type Summary, type SummaryState, type TokenMap } from "./summary.ts";

function own(value: unknown, key: PropertyKey): unknown {
  if (value === null || typeof value !== "object" || types.isProxy(value)) return;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

const TODO_ACTIONS = new Set(["create", "update", "delete", "clear", "get", "list"]);

/** Validate ignored auxiliary data by shape only; never read accessor values or retain its content. */
function safeTodoAuxiliary(details: unknown): boolean {
  const seen = new Set<object>();
  let budget = 1024;
  function visit(value: unknown, depth: number): boolean {
    if (--budget < 0) return false;
    if (value === null || typeof value === "string" || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (!value || typeof value !== "object" || types.isProxy(value) || seen.has(value) || depth >= 4) return false;
    seen.add(value);
    if (Array.isArray(value)) {
      if (value.length > 256 || Reflect.ownKeys(value).length !== value.length + 1) return false;
      for (let index = 0; index < value.length; index += 1) if (!visit(own(value, index), depth + 1)) return false;
      return true;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(value);
    return keys.length <= 32 && keys.every((key) => typeof key === "string" && visit(own(value, key), depth + 1));
  }
  if (!details || typeof details !== "object" || types.isProxy(details)) return false;
  for (const key of ["params", "error"]) {
    const field = Object.getOwnPropertyDescriptor(details, key);
    if (!field) continue;
    if (!("value" in field)) return false;
    if (key === "params" && (!field.value || typeof field.value !== "object" || Array.isArray(field.value))) return false;
    if (field.value !== undefined && !visit(field.value, 0)) return false;
  }
  return true;
}

/** Reduce a successful rpiv-todo snapshot. Never read task text, tool arguments, or results. */
export function todoProgress(event: unknown): Progress | null | undefined {
  if (own(event, "toolName") !== "todo" || own(event, "isError") !== false) return;
  const details = own(event, "details");
  const action = own(details, "action");
  const nextId = own(details, "nextId");
  const tasks = own(details, "tasks");
  if (typeof action !== "string" || !TODO_ACTIONS.has(action) || !count(nextId, Number.MAX_SAFE_INTEGER)
    || nextId === 0 || types.isProxy(tasks) || !Array.isArray(tasks) || !safeTodoAuxiliary(details)) return;
  if (tasks.length > 256) return null; // Expire the old count; never scan the oversized snapshot.
  const seen = new Set<number>();
  let total = 0;
  let completed = 0;
  for (let index = 0; index < tasks.length; index += 1) {
    const task = own(tasks, index);
    const id = own(task, "id");
    const status = own(task, "status");
    if (!count(id, Number.MAX_SAFE_INTEGER) || id === 0 || seen.has(id)) return;
    seen.add(id);
    if (status === "deleted") continue;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") return;
    total += 1;
    if (status === "completed") completed += 1;
  }
  return { completed, total };
}

function nonnegative(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.min(MAX_COUNT, value);
  return 0;
}

const STATE_ORDER = ["interaction", "pi", "subagent", "todo"] as const;
const PROGRESS_ORDER = ["todo", "subagent", "pi"] as const;
const ATTENTION_ORDER = ["input_required", "failure", "blocked"] as const;
const MAX_BATCH = 3;
const MAX_TERMINAL_BYTES = 80;
const LOCAL_EPOCH = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"; // Used only to feed the canonical encoder.
const FAILURE_PAIR_MS = 100;
const INPUT_PAIR_MS = 10;

type Failure = { generation: number; sequence: number; at: number; terminal: boolean; hinted?: boolean; unpaired?: boolean; timer?: ReturnType<typeof setTimeout> };

/** Resolve from the last assistant result, not a handled error from a nested tool call. */
function terminalCandidate(event: unknown): TerminalOutcome | undefined {
  const messages = own(event, "messages");
  if (types.isProxy(messages) || !Array.isArray(messages)) return;
  for (let index = messages.length - 1; index >= Math.max(0, messages.length - 256); index -= 1) {
    const message = own(messages, index);
    if (own(message, "role") !== "assistant") continue;
    const reason = own(message, "stopReason");
    if (reason === "aborted" || reason === "cancelled") return "cancelled";
    if (reason === "error") return "failed";
    if (reason === "stop" || reason === "length") return "completed";
    if (reason === "toolUse") return;
  }
}

/** Maintains one session's closed, content-free aggregates and event-driven deadlines. */
export class Collector {
  private active = false;
  private tokens = 0;
  private cost = 0;
  private contextPercent?: number;
  private localTodo?: Progress;
  private todoOwner?: string;
  private toolFailed = false;
  private outcome?: TerminalOutcome;
  private localFailure = false;
  private nativeInput = false;
  private inputAlerted = false;
  private inputAlertAt = -Infinity;
  private localEventId = 0;
  private piTerminalInTurn = false;
  private readonly states = new Map<PresenceSource, PresenceStateV2>();
  private readonly seenTerminals = new Set<string>();
  private terminals: PresenceTerminalV2[] = [];
  private overflow = 0;
  private terminalUntil?: number;
  private terminalTimer?: ReturnType<typeof setTimeout>;
  private readonly notices: NoticeHistory;
  private readonly failures = new Map<PresenceSource, Failure>();
  private workSince?: number;
  private workedMs = 0;
  private longRunningTimer?: ReturnType<typeof setTimeout>;
  private longRunningDone = false;

  constructor(private readonly config: Settings = settings(), private readonly changed = () => {}) {
    this.notices = new NoticeHistory(config.notify);
  }

  agentStart(): void {
    if (this.active) return; // Keep usage and the working budget through retries/continuations.
    this.active = true;
    this.localFailure = false;
    this.toolFailed = false;
    this.piTerminalInTurn = false;
    this.outcome = undefined;
    this.tokens = 0;
    this.cost = 0;
    this.longRunningDone = false;
    this.workedMs = 0;
    this.syncWorking();
  }

  agentEnd(event: unknown): void {
    if (this.active) this.outcome = terminalCandidate(event) ?? (this.toolFailed ? "failed" : "completed");
  }

  agentSettled(aborted = false): void {
    if (!this.active) return;
    this.active = false;
    const outcome = aborted ? "cancelled" : this.outcome ?? (this.toolFailed ? "failed" : "completed");
    this.localFailure = outcome === "failed";
    this.syncWorking();
    if (this.piTerminalInTurn || this.localEventId >= MAX_COUNT) return;
    const eventId = ++this.localEventId;
    this.addTerminal({ version: 2, source: "pi", generation: 0, sequence: eventId, eventId, outcome, sessionEpoch: LOCAL_EPOCH }, true, true);
  }

  message(value: unknown): void {
    if (!this.active || own(value, "role") !== "assistant") return;
    const usage = own(value, "usage");
    const total = own(usage, "totalTokens");
    let tokens: number;
    if (typeof total === "number" && Number.isFinite(total) && total >= 0) tokens = nonnegative(total);
    else tokens = nonnegative(own(usage, "input")) + nonnegative(own(usage, "output"))
        + nonnegative(own(usage, "cacheRead")) + nonnegative(own(usage, "cacheWrite"));
    this.tokens = Math.min(MAX_COUNT, this.tokens + Math.floor(tokens));
    const cost = own(usage, "cost");
    this.cost = Math.min(MAX_COUNT, this.cost + nonnegative(typeof cost === "number" ? cost : own(cost, "total")));
  }

  context(value: unknown): void {
    const percent = own(value, "percent");
    this.contextPercent = undefined;
    if (typeof percent === "number" && Number.isFinite(percent) && percent >= 0 && percent <= 100) this.contextPercent = percent;
  }

  toolResult(event: unknown, owner?: string | null): void {
    if (this.active && own(event, "isError") === true) {
      const parent = Object.getOwnPropertyDescriptor(event as object, "parentToolCallId");
      if (!parent || ("value" in parent && parent.value === undefined)) this.toolFailed = true;
    }
    // The host's registered Todo provenance is checked by the hook, not by result text/params.
    if (owner === null) return;
    if (owner !== undefined && this.todoOwner !== undefined && owner !== this.todoOwner) return;
    const next = todoProgress(event);
    if (next === undefined) return;
    this.todoOwner = owner ?? this.todoOwner;
    this.localTodo = next && next.total > 0 ? next : undefined;
  }

  clearTodo(): void {
    this.localTodo = undefined;
    this.states.delete("todo");
  }

  prompt(waiting: boolean): void {
    const started = waiting && !this.nativeInput;
    this.nativeInput = waiting;
    this.syncInput(started);
    this.syncWorking();
  }

  /** Only call with events accepted by the pinned consumer. Retained replay is quiet. */
  presence(event: PresenceEventV2, live = true): void {
    if ("eventId" in event) {
      if (event.source === "pi" && this.active) this.piTerminalInTurn = true;
      this.addTerminal(event, live);
      return;
    }
    if ("state" in event) {
      const previous = this.states.get(event.source);
      this.states.set(event.source, event);
      const reason = event.attention?.reason;
      const newEdge = live && event.attention?.occurrence === "new";
      const repeat = previous?.generation === event.generation && previous.attention?.reason === reason;
      if (newEdge && reason === "failure") {
        const pending = this.failures.get(event.source);
        // Let an already-pending semantic edge keep its input arbitration window.
        if (repeat && pending?.timer) pending.sequence = event.sequence;
        else this.acceptFailure(event, false, !repeat);
      }
      else {
        this.endPairing(event.source);
        if (newEdge && reason === "blocked" && !repeat) this.notices.add("blocked", event.source === "pi", Date.now());
      }
      this.syncInput(newEdge && reason === "input_required");
    } else {
      this.states.delete(event.source);
      this.endPairing(event.source);
      this.syncInput(false);
    }
    this.syncWorking();
  }

  private syncInput(live: boolean): void {
    if (!this.nativeInput && !this.states.has("interaction")) this.inputAlerted = false;
    else if (live && !this.inputAlerted && this.notices.add("input", true, Date.now())) {
      this.inputAlerted = true;
      this.inputAlertAt = performance.now();
    }
  }

  private endPairing(source: PresenceSource): void {
    // A new state or withdrawal breaks adjacency, not a pending input arbitration window.
    const previous = this.failures.get(source);
    if (previous?.timer) previous.unpaired = true;
    else this.failures.delete(source);
  }

  private clearFailure(source: PresenceSource): void {
    const previous = this.failures.get(source);
    if (previous?.timer) clearTimeout(previous.timer);
    this.failures.delete(source);
  }

  private acceptFailure(event: PresenceStateV2 | PresenceTerminalV2, terminal: boolean, notify: boolean): void {
    const now = performance.now();
    const prior = this.failures.get(event.source);
    const paired = prior && !prior.unpaired && prior.terminal !== terminal && prior.generation === event.generation
      && event.sequence === prior.sequence + 1 && now - prior.at <= FAILURE_PAIR_MS;
    if (paired) {
      this.clearFailure(event.source);
      if (prior.hinted) return;
    } else if (prior?.timer) {
      // Consecutive same-source edges can replace the pairing candidate, not the earlier independent hint.
      clearTimeout(prior.timer);
      this.finishFailure(event.source, prior.at);
    }
    const candidate: Failure = { terminal, generation: event.generation, sequence: event.sequence, at: now };
    this.failures.set(event.source, candidate);
    if (!notify) return;
    if (terminal) candidate.hinted = !!this.notices.add("failed", event.source === "pi", Date.now());
    else {
      candidate.timer = setTimeout(() => {
        candidate.timer = undefined;
        candidate.hinted = this.finishFailure(event.source, candidate.at);
      }, INPUT_PAIR_MS);
      candidate.timer.unref?.();
    }
  }

  private finishFailure(source: PresenceSource, at: number): boolean {
    if (Math.abs(at - this.inputAlertAt) <= INPUT_PAIR_MS) return false;
    if (!this.notices.add("failed", source === "pi", Date.now())) return false;
    this.changed();
    return true;
  }

  private addTerminal(event: PresenceTerminalV2, live: boolean, localFallback = false): void {
    const key = `${event.source}:${event.generation}:${event.eventId}`;
    if (this.seenTerminals.has(key)) return;
    this.seenTerminals.add(key);
    if (this.seenTerminals.size > 64) this.seenTerminals.delete(this.seenTerminals.values().next().value!);
    if (this.terminals.length === MAX_BATCH) this.omitTerminal();
    this.terminals.push(event);
    while (encodeTerminalBatch(this.terminals, this.overflow).value.length > MAX_TERMINAL_BYTES) this.omitTerminal();
    if (!this.terminalTimer && this.config.finalClearMs) {
      this.terminalUntil = Date.now() + this.config.finalClearMs;
      this.terminalTimer = setTimeout(() => {
        this.terminals = [];
        this.overflow = 0;
        this.terminalUntil = undefined;
        this.terminalTimer = undefined;
        this.changed();
      }, this.config.finalClearMs);
      this.terminalTimer.unref?.();
    }
    if (!live) return;
    if (event.outcome === "failed") {
      if (localFallback) this.notices.add("failed", true, Date.now());
      else this.acceptFailure(event, true, true);
    }
    else {
      this.endPairing(event.source);
      if (event.outcome === "completed") this.notices.add("completed", event.source === "pi", Date.now());
    }
  }

  private omitTerminal(): void {
    this.terminals.shift();
    this.overflow = Math.min(MAX_COUNT, this.overflow + 1);
  }

  private effectiveState(): SummaryState {
    if (this.nativeInput || this.states.has("interaction")) return "input";
    const events = [...this.states.values()];
    if (this.localFailure || events.some((e) => e.state === "error" || e.attention?.reason === "failure" || e.attention?.reason === "blocked")) return "blocked";
    if (this.active || events.some((e) => e.state === "running" || e.state === "waiting")) return "working";
    return "idle";
  }

  private syncWorking(): void {
    if (this.longRunningDone || !this.config.notify("running", true)) return;
    const now = performance.now();
    if (!this.active || this.effectiveState() !== "working") {
      if (this.workSince !== undefined) this.workedMs += now - this.workSince;
      this.workSince = undefined;
      clearTimeout(this.longRunningTimer);
      this.longRunningTimer = undefined;
      return;
    }
    if (this.longRunningTimer) return;
    this.workSince = now;
    const remaining = Math.max(0, this.config.longRunningMs - this.workedMs);
    this.longRunningTimer = setTimeout(() => {
      this.longRunningTimer = undefined;
      this.workSince = undefined;
      this.longRunningDone = true;
      if (this.notices.add("running", true, Date.now())) this.changed();
    }, remaining);
    this.longRunningTimer.unref?.();
  }

  tokensSnapshot(now = Date.now()): TokenMap {
    const todo = PROGRESS_ORDER.map((source) => {
      const event = this.states.get(source);
      return event ? event.progress : source === "todo" ? this.localTodo : undefined;
    }).find((value) => value !== undefined);
    const approved = progress(todo);
    const progressToken = approved ? `${approved.completed}/${approved.total}` : null;
    const events = STATE_ORDER.map((source) => this.states.get(source));
    const choices = events.flatMap((event) => event?.attention ? [event.attention] : []);
    choices.sort((left, right) => ATTENTION_ORDER.indexOf(left.reason) - ATTENTION_ORDER.indexOf(right.reason)
      || Number(left.occurrence === "retained") - Number(right.occurrence === "retained"));
    let attention = choices[0] ? `${choices[0].reason}:${choices[0].occurrence}` : null;
    if (this.localFailure && (!choices[0] || choices[0].reason === "blocked")) attention = "failure:new";
    const interaction = this.states.get("interaction")?.interaction;
    const input = interaction ? `ask_user:${interaction.pending}` : null;
    const aggregate = work(this.states.get("subagent")?.subagents);
    const fresh = this.terminalUntil !== undefined && this.terminalUntil > now && this.terminals.length > 0;
    const batch = fresh ? encodeTerminalBatch(this.terminals, this.overflow) : undefined;
    return {
      summary: summaryText(this.effectiveState(), progressToken, aggregate, input, fresh ? this.terminals.at(-1)?.outcome : undefined),
      v2_progress: progressToken, v2_attention: attention, v2_interaction: input, v2_subagents: workToken(aggregate),
      v2_terminals: batch?.value ?? null, v2_terminal_overflow: batch ? String(batch.overflow) : null,
      tokens: decimal(this.tokens || undefined), cost: decimal(this.cost || undefined), context: decimal(this.contextPercent),
    };
  }

  private todoCounts(): Progress | undefined {
    const state = this.states.get("todo");
    return progress(state ? state.progress : this.localTodo);
  }

  projection(now = Date.now()): Projection {
    const tokens = this.config.metadata ? this.tokensSnapshot(now) : undefined;
    return { tokens, todo: tokens ? this.todoCounts() : undefined, terminalUntil: tokens?.v2_terminals ? this.terminalUntil : undefined, notices: this.notices.snapshot(now) };
  }

  snapshot(): Summary { return numericSummary(this.tokensSnapshot(), this.todoCounts()); }

  stop(): void {
    clearTimeout(this.terminalTimer);
    clearTimeout(this.longRunningTimer);
    for (const source of this.failures.keys()) this.clearFailure(source);
  }
}
