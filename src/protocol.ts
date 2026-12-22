import { isAbsolute } from "node:path";

export const CHILD_ID = "pi-herdr-core-presence/";
export const LABEL = "pi-herdr-core-presence.v2";
const ID_SYMBOLS = "0123456789bcdfghjkmnpqrstvwxyz";
const ID = /^t[1-9][0-9bcdfghjkmnpqrstvwxyz]{0,6}$/;
const MACHINE = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
const NATIVE_STATES = ["idle", "working", "done", "blocked", "error"] as const;
const NONCE = /^[a-f0-9]{32}$/;

export type Identity = { terminal: string; socket: string };
export type Fields = Record<string, unknown>;
export function object(value: unknown): Fields | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return;
  return value as Fields;
}

export function localId(value: unknown): value is string {
  if (typeof value !== "string" || !ID.test(value)) return false;
  let id = Number(value[1]);
  // Moving to the next width places nine IDs before the first new run.
  for (const symbol of value.slice(2)) id = id * 30 - 20 + ID_SYMBOLS.indexOf(symbol);
  return id <= 0xffff_ffff;
}

/** Core returns qualified remote IDs; accept neither terminal aliases nor arbitrary command text. */
export function address(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 41) return false;
  const slash = value.indexOf("/");
  if (slash === -1) return localId(value);
  const machine = value.slice(0, slash);
  return MACHINE.test(machine) && !/^t[1-9][0-9bcdfghjkmnpqrstvwxyz]*$/.test(machine)
    && localId(value.slice(slash + 1));
}

export function socketPath(value: unknown): value is string {
  // Disallow abstract sockets and truncation by sockaddr_un/node: this must be an absolute path.
  return typeof value === "string" && isAbsolute(value) && Buffer.byteLength(value) <= 107
    && !/[\u0000-\u001f\u007f]/.test(value);
}

export function inheritedIdentity(env: NodeJS.ProcessEnv): Identity | undefined {
  const terminal = env.HC_TERMINAL_ID;
  const socket = env.HC_TERMINAL_SOCKET;
  if (localId(terminal) && socketPath(socket)) return { terminal, socket };
}

export function extensionIdentity(mode: string, tty: boolean, env: NodeJS.ProcessEnv): Identity | undefined {
  if (mode !== "tui" || !tty || env.PI_PROGRAM_STATUS === "0" || env.PI_SUBAGENT_RUN_ID) return;
  if (env.PI_SUBAGENT_DEPTH && env.PI_SUBAGENT_DEPTH !== "0") return;
  // Legacy HERDR_* vars are never used. They may be inherited into a genuinely managed Core terminal.
  return inheritedIdentity(env);
}

export function liveProcess(value: unknown): Fields | undefined {
  const row = object(value);
  if (row?.state === "live" && typeof row.pid === "number" && Number.isSafeInteger(row.pid) && row.pid > 0) return row;
}

export type NativeState = (typeof NATIVE_STATES)[number];

export function nativePiState(row: Fields | undefined): NativeState | undefined {
  const status = object(row?.status);
  if (status?.app === "pi") return NATIVE_STATES.find((state) => state === status.state);
}

export function managedProcess(value: unknown, terminal: string, pid: number): boolean {
  const row = liveProcess(value);
  return row !== undefined && row.address === terminal && row.pid === pid;
}

export function isNonce(value: unknown): value is string {
  return typeof value === "string" && NONCE.test(value);
}

export function hasWitness(value: unknown, nonce: string): boolean {
  const row = liveProcess(value);
  if (!row || !nativePiState(row) || !isNonce(nonce)) return false;
  const record = object(object(row.records)?.[`${CHILD_ID}${nonce}`]);
  return record?.state === "idle" && Object.keys(record).length === 1;
}

export function childOsc(nonce: string, clear = false): string {
  if (!isNonce(nonce)) throw new Error("Invalid Core presence nonce");
  const state = clear ? "clear" : "idle";
  return `\x1b]7501;state=${state}:id=${CHILD_ID}${nonce}\x07`;
}
