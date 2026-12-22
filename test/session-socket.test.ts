import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { setTimeout as immediate } from "node:timers/promises";
import { CHILD_ID, LABEL, type Fields } from "../src/protocol.ts";
import { settings } from "../src/notifications.ts";
import { ownTerminal } from "../src/rpc.ts";
import { CorePresenceSession, LatestLabel } from "../src/session.ts";

function response(result: unknown): string {
  return `${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n`;
}

async function withSocket(
  handle: (request: Fields, socket: Socket) => void,
  exercise: (path: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(process.cwd(), ".test-socket-"));
  const path = join(dir, "hc.sock");
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString();
      if (pending.endsWith("\n")) handle(JSON.parse(pending), socket);
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    await exercise(path);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

test("latest label is distinct, serialized, and coalesced; stop fences pending writes", async () => {
  const hold = deferred();
  const finish = deferred();
  const writes: string[] = [];
  const queue = new LatestLabel(async (value) => {
    writes.push(value);
    if (value === "A") await hold.promise;
    if (value === "C") await finish.promise;
  });
  queue.set("not yet dispatched");
  queue.set("A");
  await immediate(0);
  expect(writes).toEqual(["A"]);
  queue.set("A");
  queue.set("B");
  queue.set("C");
  queue.set("C");
  hold.release();
  await immediate(0);
  expect(writes).toEqual(["A", "C"]);
  queue.set("D");
  const drained = queue.stop();
  queue.set("E");
  finish.release();
  await drained;
  expect(writes).toEqual(["A", "C"]);
});

test("direct Pi activation, nonce proof, namespaced updates, and bounded cleanup over a fake Unix socket", async () => {
  const records: Fields = {};
  const labels: Record<string, string> = { foreign: "leave me alone" };
  const requests: Fields[] = [];
  const oscs: string[] = [];
  const initialLabel = deferred();
  const replacementLabel = deferred();
  let writes = 0;
  let pid = 42;
  await withSocket((request, socket) => {
    requests.push(request);
    if (request.method === "terminal.label") {
      const params = request.params as { labels: Record<string, string> };
      Object.assign(labels, params.labels);
      writes += 1;
      if (writes === 1) initialLabel.release();
      if (writes === 3) replacementLabel.release();
    }
    const frame = response({ address: "t1", state: "live", pid, status: { app: "pi", state: "idle" }, records, labels });
    socket.write(frame.slice(0, 10), () => socket.end(frame.slice(10)));
  }, async (path) => {
    const client = ownTerminal({ terminal: "t1", socket: path });
    // An interactive Pi child of a still-live Core shell must not publish or clear anything.
    const nested = new CorePresenceSession("t1", 99, client, (osc) => oscs.push(osc));
    let nestedReady = false;
    await nested.start(() => { nestedReady = true; });
    await nested.stop();
    expect(nestedReady).toBe(false);
    expect(oscs).toEqual([]);
    expect(requests.map((r) => r.method)).toEqual(["terminal.get"]);

    const create = () => new CorePresenceSession("t1", pid, client, (osc) => {
      oscs.push(osc);
      const id = /:id=([^\x07]+)/.exec(osc)?.[1];
      if (!id) throw new Error("missing marker id");
      if (osc.includes("state=idle")) records[id] = { state: "idle" };
      else delete records[id];
    });
    const direct = create();
    direct.collector.context({ percent: 15 });
    await direct.start();
    await initialLabel.promise;
    const reported = JSON.parse(labels[LABEL]);
    expect(records[`${CHILD_ID}${reported.nonce}`]).toEqual({ state: "idle" });
    expect(reported.v).toBe(2);
    expect(reported.tokens.context).toBe("15");
    await direct.stop();
    expect(labels).toEqual({ foreign: "leave me alone", [LABEL]: "" });
    expect(records).toEqual({});
    expect(oscs).toHaveLength(2);
    expect(oscs[1]).toContain(`state=clear:id=${CHILD_ID}`);
    const labelRequests = requests.filter((r) => r.method === "terminal.label");
    expect(labelRequests).toEqual([
      { id: 1, jsonrpc: "2.0", method: "terminal.label", params: { terminal: "t1", labels: { [LABEL]: JSON.stringify(reported) } } },
      { id: 1, jsonrpc: "2.0", method: "terminal.label", params: { terminal: "t1", labels: { [LABEL]: "" } } },
    ]);
    pid = 43;
    const next = create();
    await next.start();
    await replacementLabel.promise;
    expect(JSON.parse(labels[LABEL]).nonce).not.toBe(reported.nonce);
    const replacement = JSON.stringify({ v: 2, nonce: "a".repeat(32) });
    const witness = `${CHILD_ID}${"a".repeat(32)}`;
    // The terminal ID has been retained, but the old Pi session no longer owns it.
    pid = 44;
    records[witness] = { state: "idle" };
    labels[LABEL] = replacement;
    await next.stop();
    expect(labels[LABEL]).toBe(replacement);
    expect(records[witness]).toEqual({ state: "idle" });
  });
});

test("without an OSC round trip startup never writes labels and shutdown cancels a pending probe", async () => {
  const calls: string[] = [];
  const oscs: string[] = [];
  const session = new CorePresenceSession("t1", 42, {
    get: async () => ({ address: "t1", state: "live", pid: 42, status: { app: "pi", state: "idle" } }),
    label: async (label) => { calls.push(label); },
  }, (osc) => oscs.push(osc));
  let ready = false;
  const start = session.start(() => { ready = true; });
  await immediate(0);
  await session.stop();
  await start;
  expect(ready).toBe(false);
  expect(calls).toEqual([]);
  expect(oscs).toHaveLength(1); // Never clear an unconfirmed marker.
});

test("Unix client timeout, invalid envelope, oversized frame, and abort are silent", async () => {
  let behavior = "stall";
  await withSocket((_, socket) => {
    if (behavior === "bad") socket.end('{"jsonrpc":"2.0","id":9,"result":true}\n');
    if (behavior === "large") socket.end("x".repeat(128 * 1024 + 1));
    if (behavior === "partial") socket.end('{"jsonrpc":"2.0","id":1');
  }, async (path) => {
    const client = ownTerminal({ terminal: "t1", socket: path }, 50);
    for (const next of ["stall", "bad", "large", "partial"]) {
      behavior = next;
      expect(await client.get()).toBeUndefined();
    }
    behavior = "stall";
    const abort = new AbortController();
    const pending = client.get(abort.signal);
    abort.abort();
    expect(await pending).toBeUndefined();
  });
});

test("an unreported Core program gets neither an OSC marker nor a label", async () => {
  const oscs: string[] = [];
  let reads = 0;
  let writes = 0;
  const session = new CorePresenceSession("t1", 42, {
    get: async () => { reads += 1; return { address: "t1", state: "live", pid: 42, status: null }; },
    label: async () => { writes += 1; },
  }, (osc) => oscs.push(osc));
  await session.start();
  await session.stop();
  expect(reads).toBe(8);
  expect(oscs).toEqual([]);
  expect(writes).toBe(0);
});

test("label writes cease after Core clears the marker", async () => {
  const record: Fields = {};
  const labels: string[] = [];
  let checked = deferred();
  const session = new CorePresenceSession("t1", 42, {
    get: async () => { checked.release(); return { address: "t1", state: "live", pid: 42, status: { app: "pi", state: "idle" }, records: record }; },
    label: async (value) => { labels.push(value); },
  }, (osc) => {
    const id = /:id=([^\x07]+)/.exec(osc)?.[1];
    if (id && osc.includes("state=idle")) record[id] = { state: "idle" };
    else throw new Error("must not clear a missing or foreign marker");
  });
  await session.start();
  await immediate(0);
  expect(labels).toHaveLength(1);
  delete record[Object.keys(record)[0]];
  checked = deferred();
  session.collector.context({ percent: 20 });
  session.refresh();
  await checked.promise;
  await immediate(0);
  session.collector.context({ percent: 30 });
  session.refresh();
  await session.stop();
  expect(labels).toHaveLength(1);
});

test("terminal expiry refreshes the owned label once; late collector edges after stop cannot write", async () => {
  const records: Fields = {};
  const writes: string[] = [];
  const row = { address: "t1", state: "live", pid: 42, status: { app: "pi", state: "idle" }, records, labels: {} as Record<string, string> };
  const session = new CorePresenceSession("t1", 42, {
    get: async () => row,
    label: async (value) => { writes.push(value); row.labels[LABEL] = value; },
  }, (osc) => {
    const id = /:id=([^\x07]+)/.exec(osc)?.[1];
    if (!id) throw new Error("missing marker id");
    if (osc.includes("state=clear")) delete records[id];
    else records[id] = { state: "idle" };
  }, settings({ PI_HERDR_PRESENCE_FINAL_CLEAR_MS: "35" }));
  await session.start();
  await immediate(0);
  session.collector.agentStart();
  session.collector.agentSettled(true);
  session.refresh();
  await immediate(0);
  expect(JSON.parse(writes.at(-1)!).tokens.v2_terminals).toBe("pi:0:1:cancelled");
  await immediate(60);
  expect(JSON.parse(writes.at(-1)!).tokens.v2_terminals).toBeNull();
  expect(writes).toHaveLength(3);
  await session.stop();
  session.collector.prompt(true);
  session.refresh();
  expect(writes.at(-1)).toBe("");
  expect(writes).toHaveLength(4);
});

test("inconclusive ownership read skips a write but allows a later event", async () => {
  const records: Fields = {};
  const writes: string[] = [];
  let offline = false;
  const session = new CorePresenceSession("t1", 42, {
    get: async () => offline ? undefined : { address: "t1", state: "live", pid: 42, status: { app: "pi", state: "idle" }, records },
    label: async (value) => { writes.push(value); },
  }, (osc) => {
    const id = /:id=([^\x07]+)/.exec(osc)?.[1];
    if (id) records[id] = { state: "idle" };
  });
  await session.start();
  await immediate(0);
  offline = true;
  session.collector.context({ percent: 10 });
  session.refresh();
  await immediate(0);
  expect(writes).toHaveLength(1);
  offline = false;
  session.collector.context({ percent: 20 });
  session.refresh();
  await immediate(0);
  expect(JSON.parse(writes.at(-1)!).tokens.context).toBe("20");
  await session.stop();
});
