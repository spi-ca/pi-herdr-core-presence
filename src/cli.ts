import { spawn } from "node:child_process";
import { address, inheritedIdentity, liveProcess, nativePiState, object, type NativeState } from "./protocol.ts";
import { MAX_LIST_BYTES, RpcReply, rpcRequest } from "./rpc.ts";
import { NOTICES } from "./notifications.ts";
import { freshPresence, numericSummary, summaryText, type Summary, type TokenMap } from "./summary.ts";

// Core 0.1.23 allows 15s to start plus a bounded remote-list wait.
const CORE_LIST_MS = 22_000;
type Row = {
  address: string;
  attach: string;
  status?: NativeState;
  attention?: "blocked" | "error";
  summary?: Summary;
  tokens?: TokenMap;
  presenceAttention?: "input" | "error" | "blocked";
  notifications?: Array<NonNullable<ReturnType<typeof freshPresence>>["notifications"][number] & (typeof NOTICES)[keyof typeof NOTICES]>;
};

type Group = {
  parent: string;
  children: string[];
  childCounts: { working: number; idle: number; attention: number; unknown: number };
  main_summary?: string;
};

function liveRows(value: unknown) {
  const terminals = object(value)?.terminals;
  if (!Array.isArray(terminals) || terminals.length > 4096) throw new Error("Invalid Core terminal list");
  const rows = new Map<string, NonNullable<ReturnType<typeof liveProcess>>>();
  const seen = new Set<string>();
  for (const terminal of terminals) {
    const row = liveProcess(terminal);
    if (!row || !address(row.address)) continue;
    if (seen.has(row.address)) rows.delete(row.address); // Fail closed on ambiguous addresses.
    else rows.set(row.address, row);
    seen.add(row.address);
  }
  return rows;
}

function projectRow(address: string, row: Parameters<typeof nativePiState>[0], now: number): Row | undefined {
  const status = nativePiState(row);
  if (!status) return;
  const result: Row = { address, attach: `bun run attach ${address}`, status };
  if (status === "blocked" || status === "error") result.attention = status;
  const presence = freshPresence(row, now);
  if (presence?.tokens) {
    result.tokens = presence.tokens;
    result.summary = numericSummary(result.tokens, presence.todo);
    const state = result.tokens.summary.split(" · ", 1)[0];
    if (state === "input") result.presenceAttention = "input";
    else if (result.tokens.v2_attention?.startsWith("failure:")) result.presenceAttention = "error";
    else if (state === "blocked") result.presenceAttention = "blocked";
  }
  if (presence?.notifications.length) result.notifications = presence.notifications.map((entry) => ({ ...entry, ...NOTICES[entry.kind] }));
  return result;
}

/** This is the only path from Core's public terminal records to CLI output. */
export function listPresence(value: unknown, now = Date.now()): Row[] {
  return [...liveRows(value)].flatMap(([address, row]) => projectRow(address, row, now) ?? []);
}

/** Direct live children of each live parent, using Core's already-localized `parent` address. */
export function listGroups(value: unknown, now = Date.now()): Group[] {
  const live = liveRows(value);
  const groups = new Map<string, Group>();
  const projects = new Map([...live].map(([key, row]) => [key, projectRow(key, row, now)]));
  for (const [child, row] of live) {
    const parent = row.parent;
    if (!address(parent) || parent === child || !live.has(parent)) continue;
    let group = groups.get(parent);
    if (!group) {
      group = { parent, children: [], childCounts: { working: 0, idle: 0, attention: 0, unknown: 0 } };
      groups.set(parent, group);
    }
    group.children.push(child);
    const pi = projects.get(child);
    const native = object(row.status)?.state;
    if (pi?.attention || pi?.presenceAttention || native === "blocked" || native === "error") group.childCounts.attention += 1;
    else if (native === "working" || pi?.tokens?.summary.startsWith("working")) group.childCounts.working += 1;
    else if (native === "done" || native === "idle") group.childCounts.idle += 1;
    else group.childCounts.unknown += 1;
  }
  return [...groups.values()].flatMap((group) => {
    const pi = [group.parent, ...group.children].flatMap((member) => projects.get(member) ?? []);
    if (!pi.length) return [];
    const only = pi[0];
    if (pi.length === 1) {
      const native = only.status;
      const state = native === "working" ? "working" : native === "blocked" || native === "error" ? "blocked" : "idle";
      group.main_summary = only.tokens?.summary ?? summaryText(state, null, undefined, null);
    }
    return group;
  });
}

export function coreCommand(which: (program: string) => string | null): [string, ...string[]] | undefined {
  const binary = which("herdr-core") ?? which("hc");
  if (binary) return [binary];
  const mise = which("mise");
  if (mise) return [mise, "exec", "--", "herdr-core"];
}

export function coreEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.HC_SOCKET) return env;
  const own = inheritedIdentity(env);
  if (own) return { ...env, HC_SOCKET: own.socket };
  return env;
}

type Command = [string, ...string[]];

/** Core's short `ls --json` rows omit labels and records. `connect` returns one full snapshot. */
export function readList(command: Command, env: NodeJS.ProcessEnv, timeout = CORE_LIST_MS): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const [binary, ...args] = command;
    const child = spawn(binary, [...args, "connect"], { env, shell: false, stdio: ["pipe", "pipe", "ignore"] });
    const reply = new RpcReply(MAX_LIST_BYTES);
    let settled = false;
    const timer = setTimeout(() => fail(), timeout);
    function fail() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      reject(new Error("Could not read terminal.list from Herdr Core"));
    }
    child.once("error", fail);
    child.once("close", fail);
    child.stdin.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      try {
        const frame = reply.read(chunk);
        if (!frame) return;
        settled = true;
        clearTimeout(timer);
        resolve(frame.result);
        child.kill("SIGKILL");
      } catch { fail(); }
    });
    child.stdin.end(rpcRequest("terminal.list", {}));
  });
}

async function main(args: string[]): Promise<number> {
  const [action, target] = args;
  const groups = action === "list" && args.length === 2 && target === "--groups";
  if (!groups && !(action === "list" && args.length === 1) && !(action === "attach" && args.length === 2 && address(target))) {
    console.error("Usage: bun run list [--groups] | bun run attach <tN or machine/tN>");
    return 2;
  }
  const command = coreCommand((program) => Bun.which(program));
  if (!command) {
    console.error("Herdr Core not found (herdr-core, hc, or mise)");
    return 1;
  }
  const env = coreEnv(process.env);
  if (action === "attach") {
    const child = Bun.spawn([...command, "attach", target], { env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    return child.exited;
  }
  const snapshot = await readList(command, env);
  console.log(JSON.stringify(groups ? listGroups(snapshot) : listPresence(snapshot), null, 2));
  return 0;
}

if (import.meta.main) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch {
    // Transport errors or raw Core stderr can contain private paths or terminal content.
    console.error("Herdr Core presence command failed");
    process.exitCode = 1;
  }
}
