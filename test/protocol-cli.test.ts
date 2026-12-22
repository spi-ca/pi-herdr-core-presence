import { expect, test } from "bun:test";
import { coreCommand, coreEnv, listGroups, listPresence, readList } from "../src/cli.ts";
import { address, CHILD_ID, childOsc, extensionIdentity, LABEL, localId, managedProcess } from "../src/protocol.ts";
import { encodeLabel, freshPresence, type TokenMap } from "../src/summary.ts";

const NONCE = "0123456789abcdef0123456789abcdef";
const OTHER = "ffeeddccbbaa0099ffeeddccbbaa0099";
const WITNESS = `${CHILD_ID}${NONCE}`;
const TOKENS: TokenMap = {
  summary: "idle · 1/3", v2_progress: "1/3", v2_attention: null, v2_interaction: null, v2_subagents: null,
  v2_terminals: null, v2_terminal_overflow: null, tokens: "499", context: null, cost: null,
};
const ROW = {
  address: "t1", state: "live", pid: 123, status: { app: "pi", state: "idle" },
  records: { [WITNESS]: { state: "idle" } },
  labels: { [LABEL]: encodeLabel(NONCE, { tokens: TOKENS, todo: { completed: 1, total: 3 }, notices: [] }) },
};

function coreId(n: number): string {
  let rest = n - 1;
  let width = 0;
  let count = 9;
  while (rest >= count) {
    rest -= count;
    count *= 30;
    width += 1;
  }
  let tail = "";
  for (let i = 0; i < width; i += 1) {
    tail = "0123456789bcdfghjkmnpqrstvwxyz"[rest % 30] + tail;
    rest = Math.floor(rest / 30);
  }
  return `t${rest + 1}${tail}`;
}

test("activation accepts only the complete inherited Core identity in a root TUI with a TTY", () => {
  const env = { HC_TERMINAL_ID: "t1b", HC_TERMINAL_SOCKET: "/run/user/1000/hc.sock" };
  const legacy = { HERDR_ENV: "1", HERDR_PANE_ID: "t1b", HERDR_SOCKET_PATH: "/run/user/1000/herdr.sock" };
  expect(extensionIdentity("tui", true, { ...legacy, ...env })).toEqual({ terminal: "t1b", socket: env.HC_TERMINAL_SOCKET });
  for (const mode of ["rpc", "print", "json"]) expect(extensionIdentity(mode, true, env)).toBeUndefined();
  expect(extensionIdentity("tui", false, env)).toBeUndefined();
  for (const bad of [legacy, { ...env, PI_PROGRAM_STATUS: "0" }, { ...env, PI_SUBAGENT_DEPTH: "1" }, { ...env, PI_SUBAGENT_RUN_ID: "x" },
    { ...env, HC_TERMINAL_ID: "remote/t1" }, { ...env, HC_TERMINAL_ID: "t01" }, { ...env, HC_TERMINAL_SOCKET: "hc.sock" },
    { ...env, HC_TERMINAL_SOCKET: "/do\u0000not" }, { ...env, HC_TERMINAL_SOCKET: `/${"π".repeat(54)}` }]) {
    expect(extensionIdentity("tui", true, bad)).toBeUndefined();
  }
  expect(managedProcess(ROW, "t1", 123)).toBe(true);
  expect(managedProcess({ ...ROW, foreground: { pid: 124 } }, "t1", 124)).toBe(false);
  expect(managedProcess(ROW, "t2", 123)).toBe(false);
  expect(managedProcess({ ...ROW, state: "finished" }, "t1", 123)).toBe(false);
});

test("addresses match the Core counter grammar/range and never introduce shell tokens", () => {
  for (const n of [1, 9, 10, 279, 280, 0xffff_ffff]) expect(localId(coreId(n))).toBe(true);
  for (const bad of [coreId(0x1_0000_0000), "t1a", "t1l", "t1\n", "t0", "T1", "custom", "--json", "remote/t1", " t1"]) {
    expect(localId(bad)).toBe(false);
  }
  expect(address("box.example-2/t1b")).toBe(true);
  for (const bad of ["other/-t1", "a/b/t1", "t1/t2", "_remote/t1", "/t1", "remote;id/t1", "remote/t1\x1b"]) {
    expect(address(bad)).toBe(false);
  }
});

test("the OSC witness has no app, title or message; clear targets its exact opaque ID", () => {
  expect(childOsc(NONCE)).toBe(`\x1b]7501;state=idle:id=${WITNESS}\x07`);
  expect(childOsc(NONCE, true)).toBe(`\x1b]7501;state=clear:id=${WITNESS}\x07`);
  expect(() => childOsc("x\x07")).toThrow();
});

test("summary disappears across kept loss, replacement (including reused PID), clear, or missing live Pi", () => {
  expect(freshPresence(ROW)?.tokens).toEqual(TOKENS);
  for (const row of [
    { ...ROW, pid: null }, { ...ROW, state: "finished" }, { ...ROW, pid: 321, records: {} },
    { ...ROW, records: { [`${CHILD_ID}${OTHER}`]: { state: "idle" } } },
    { ...ROW, records: { [WITNESS]: { state: "working" } } },
    { ...ROW, records: { [WITNESS]: { state: "idle", msg: "not this protocol" } } },
    { ...ROW, records: {} }, { ...ROW, status: null }, { ...ROW, labels: {} },
    { ...ROW, labels: { [LABEL]: "{invalid" } }, { ...ROW, labels: { [LABEL]: "π".repeat(1025) } },
  ]) expect(freshPresence(row)).toBeUndefined();
});

test("CLI preserves native attention, validates ten tokens and never prints input/native text", () => {
  const secret = "PRIVATE\x1b[31m";
  const now = 10_000;
  const expiration = now + 100;
  const input = { ...TOKENS, summary: "input · 1/3 · input 0", v2_interaction: "ask_user:0", v2_attention: "input_required:new" };
  const rows = listPresence({ terminals: [
    { ...ROW, status: { app: "pi", state: "blocked", msg: secret, title: secret }, argv: [secret], cwd: secret },
    { ...ROW, address: "box/t2", status: { app: "pi", state: "error", msg: secret }, records: {} },
    { ...ROW, address: "box/t3", status: { app: "pi", state: "error" }, labels: { [LABEL]: JSON.stringify({
      v: 2, nonce: NONCE, tokens: { ...input, context: "101", cost: secret, cwd: secret },
      notices: [{ id: 1, kind: "input", expiresAt: expiration, body: secret }, { id: 2, kind: secret, expiresAt: expiration }],
    }) } },
    { ...ROW, address: "t5", status: { app: "other", state: "blocked" } },
    { ...ROW, address: "box/$(shell)", status: { app: "pi", state: "working" } },
  ] }, now);
  expect(rows.map(({ address, status, attention, presenceAttention }) => [address, status, attention, presenceAttention])).toEqual([
    ["t1", "blocked", "blocked", undefined], ["box/t2", "error", "error", undefined], ["box/t3", "error", "error", "input"],
  ]);
  expect(rows[0].summary).toEqual({ tokens: 499, todo: { completed: 1, total: 3 } });
  expect(rows[2].tokens).toEqual(input);
  expect(rows[2].notifications?.map((notice) => notice.title)).toEqual(["Pi · ? Waiting for input"]);
  expect(JSON.stringify(rows)).not.toContain("PRIVATE");
  expect(() => listPresence({ bad: "schema" })).toThrow();
});

test("reader independently drops expired terminal suffix/tokens and alert data", () => {
  const tokens = { ...TOKENS, summary: "idle · 1/3 · terminal cancelled", v2_terminals: "pi:0:1:cancelled", v2_terminal_overflow: "0" };
  const row = { ...ROW, labels: { [LABEL]: encodeLabel(NONCE, { tokens, terminalUntil: 101, notices: [{ id: 1, kind: "input", expiresAt: 101 }] }) } };
  expect(freshPresence(row, 100)?.tokens).toEqual(tokens);
  expect(freshPresence(row, 101)).toEqual({ tokens: TOKENS, notifications: [] });
});

test("groups use Core-qualified parent relationships, and only a sole Pi supplies main_summary", () => {
  const worker = { ...ROW, address: "box/t2", parent: "t1", status: { app: "other", state: "working" } };
  const remotePi = { ...ROW, address: "box/t3", parent: "box/t2", status: { app: "pi", state: "blocked" } };
  const snapshot = { terminals: [
    ROW, worker, remotePi, { ...worker, address: "box/t4", parent: "box/t2", status: null },
    { ...ROW, address: "t3", parent: "box/t2", pid: null },
    { ...ROW, address: "t4", parent: "box/t4; arbitrary label" },
  ] };
  expect(listGroups(snapshot)).toEqual([
    { parent: "t1", children: ["box/t2"], childCounts: { working: 1, idle: 0, attention: 0, unknown: 0 }, main_summary: TOKENS.summary },
    { parent: "box/t2", children: ["box/t3", "box/t4"], childCounts: { working: 0, idle: 0, attention: 1, unknown: 1 }, main_summary: TOKENS.summary },
  ]);
  const multiple = { terminals: [...snapshot.terminals, { ...remotePi, address: "box/t5" }] };
  expect(listGroups(multiple)[1].main_summary).toBeUndefined();
});

test("list and attach use the same executable and Core socket selection", () => {
  expect(coreCommand((app) => `/bin/${app}`)).toEqual(["/bin/herdr-core"]);
  expect(coreCommand((app) => app === "hc" ? "/bin/hc" : null)).toEqual(["/bin/hc"]);
  expect(coreCommand((app) => app === "mise" ? "/bin/mise" : null)).toEqual(["/bin/mise", "exec", "--", "herdr-core"]);
  expect(coreCommand(() => null)).toBeUndefined();
  expect(coreEnv({ HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: "/custom/core.sock" }).HC_SOCKET).toBe("/custom/core.sock");
  expect(coreEnv({ HC_TERMINAL_ID: "t7", HC_TERMINAL_SOCKET: "/custom/core.sock", HC_SOCKET: "/explicit" }).HC_SOCKET).toBe("/explicit");
  expect(coreEnv({ HC_TERMINAL_SOCKET: "/inherited-but-no-id" }).HC_SOCKET).toBeUndefined();
});

test("CLI spawns a one-shot connect without reading/rendering raw stderr", async () => {
  const script = `
    const request = JSON.parse(await Bun.stdin.text());
    if (process.argv.at(-1) !== "connect" || request.method !== "terminal.list" || process.env.HC_SOCKET !== "/same-core") process.exit(12);
    console.error("private stderr");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { terminals: [] } }) + "\\n");
  `;
  expect(await readList([process.execPath, "-e", script, "--"], { HC_SOCKET: "/same-core" })).toEqual({ terminals: [] });
  await expect(readList([process.execPath, "-e", "setInterval(() => {}, 1000)", "--"], {}, 35)).rejects.toThrow("Could not read terminal.list");
});

test("generic progress does not imply Todo progress", () => {
  const labels = { [LABEL]: encodeLabel(NONCE, { tokens: TOKENS, notices: [] }) };
  const [row] = listPresence({ terminals: [{ ...ROW, labels }] });
  expect(row.tokens?.v2_progress).toBe("1/3");
  expect(row.summary?.todo).toBeUndefined();
});
