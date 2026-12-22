import { expect, test } from "bun:test";
import { createPresenceConsumer, createPresenceProducer, EVENT_NAMES } from "@pi/presence";
import { Collector, todoProgress } from "../src/collector.ts";

import { settings } from "../src/notifications.ts";
const todo = (tasks: unknown) => ({ toolName: "todo", isError: false, details: { action: "list", nextId: 4, tasks } });

const assistant = (usage: unknown) => ({ role: "assistant", content: "never project", usage });

test("usage is numeric, bounded, run-scoped, and does not read message text", () => {
  const collector = new Collector();
  collector.message(assistant({ totalTokens: 100 }));
  expect(collector.snapshot()).toEqual({});
  collector.agentStart();
  collector.message({ role: "user", usage: { totalTokens: 100 } });
  collector.message(assistant({ totalTokens: 21, input: 999, cost: { total: 0.000501 } }));
  collector.agentStart();
  collector.message(assistant({ totalTokens: -1, input: 2, output: 13, cacheRead: 1, cacheWrite: NaN, cost: { total: "private" } }));
  collector.context({ percent: 24.75 });
  expect(collector.snapshot()).toEqual({ tokens: 37, costMicros: 501, contextPercent: 25 });
  collector.message(assistant({ totalTokens: Number.MAX_VALUE, cost: { total: Number.MAX_VALUE } }));
  expect(collector.snapshot()).toEqual({ tokens: 1_000_000, costMicros: 1_000_000_000_000, contextPercent: 25 });
  collector.agentSettled();
  collector.agentStart();
  collector.context({ percent: Infinity });
  expect(collector.snapshot()).toEqual({});
});

test("Todo collects statuses only, rejects unrelated events and never reads task text or accessors", () => {
  const tasks = [
    { id: 1, status: "completed", get subject() { throw new Error("private task text was read"); } },
    { id: 2, status: "deleted" },
    { id: 3, status: "in_progress" },
  ];
  const event = todo(tasks);
  const corrupt = todo(tasks);
  Object.defineProperty(corrupt.details, "params", { get() { throw new Error("task arguments were read"); } });
  expect(todoProgress(corrupt)).toBeUndefined();
  expect(todoProgress(event)).toEqual({ completed: 1, total: 2 });
  for (const invalid of [todo([...tasks, tasks[0]]), todo(Array(1)),
    todo([{ id: 1, status: "private" }]), todo([{ id: 1, get status() { throw new Error("getter"); } }]),
    { ...event, isError: true }, { ...event, toolName: "other" }]) {
    expect(todoProgress(invalid)).toBeUndefined();
  }
  const collector = new Collector();
  collector.toolResult(event);
  expect(collector.snapshot()).toEqual({ todo: { completed: 1, total: 2 } });
  expect(todoProgress(todo(Array(257)))).toBeNull();
  collector.toolResult(todo(Array(257)));
  expect(collector.snapshot()).toEqual({});
  collector.toolResult(event);
  collector.toolResult(todo([]));
  expect(collector.snapshot()).toEqual({});
  collector.toolResult(event);
  collector.clearTodo();
  expect(collector.snapshot()).toEqual({});
});

test("uses real V2 retained state and withdrawal receipts, not spoofed events", () => {
  const collector = new Collector();
  const consumer = createPresenceConsumer({ id: "pi-herdr-core-presence" })!;
  const emit = (name: string, wire: unknown) => {
    const accepted = consumer.accept(name, wire);
    if (accepted) collector.presence(accepted);
  };
  const subagent = createPresenceProducer({ source: "subagent", emit })!;
  const todos = createPresenceProducer({ source: "todo", emit })!;
  try {
    const counts = { running: 3, cancelling: 0, queued: 1, completed: 2, failed: 1, cancelled: 2, omitted: 0 };
    const state = { version: 2, source: "subagent", generation: 0, sequence: 1, state: "running", subagents: counts };
    expect(subagent.activate()).toBe(true);
    expect(todos.activate()).toBe(true);
    expect(subagent.publishState(state)).toBe(true);
    expect(consumer.activate()).toBe(true);
    expect(collector.snapshot()).toEqual({ subagents: counts });
    emit(EVENT_NAMES.state, { ...state, sequence: 2, subagents: { ...counts, failed: 999 }, sessionEpoch: consumer.ready.sessionEpoch });
    expect(collector.snapshot().subagents?.failed).toBe(1);
    collector.toolResult(todo([{ id: 1, status: "completed" }]));
    expect(todos.publishState({ version: 2, source: "todo", generation: 0, sequence: 1, state: "running", progress: { completed: 3, total: 4 } })).toBe(true);
    expect(collector.snapshot().todo).toEqual({ completed: 3, total: 4 });
    expect(todos.withdraw({ version: 2, source: "todo", generation: 0, sequence: 2 })).toBe(true);
    expect(collector.snapshot().todo).toEqual({ completed: 1, total: 1 });
    expect(subagent.withdraw({ version: 2, source: "subagent", generation: 0, sequence: 2 })).toBe(true);
    expect(collector.snapshot().subagents).toBeUndefined();
    expect(new Collector().snapshot()).toEqual({});
  } finally {
    consumer.deactivate();
    subagent.deactivate();
    todos.deactivate();
  }
});

test("Pi settles only once, keeps usage across continuation, and cancellation overrides the candidate", () => {
  const collector = new Collector();
  const end = (reason: string) => ({ messages: [{ role: "assistant", stopReason: reason, get content() { throw Error("private"); } }] });
  collector.agentStart();
  collector.message(assistant({ totalTokens: 4 }));
  collector.toolResult({ isError: true, parentToolCallId: "nested" });
  collector.agentEnd(end("toolUse"));
  expect(collector.tokensSnapshot()).toMatchObject({ summary: "working", v2_terminals: null });
  collector.agentStart();
  collector.toolResult({ isError: true });
  collector.agentEnd(end("error"));
  collector.message(assistant({ totalTokens: 2 }));
  collector.agentEnd(end("stop"));
  collector.agentSettled();
  collector.agentSettled();
  expect(collector.tokensSnapshot()).toMatchObject({ summary: "idle · terminal completed", v2_terminals: "pi:0:1:completed", tokens: "6" });
  expect(collector.projection().notices).toEqual([]);
  collector.agentStart();
  collector.agentEnd(end("error"));
  collector.agentSettled(true);
  expect(collector.tokensSnapshot().summary).toBe("idle · terminal cancelled");
  expect(collector.projection().notices).toEqual([]);
  collector.agentStart();
  collector.toolResult({ isError: true, get parentToolCallId() { throw Error("private parent"); } });
  collector.agentEnd(end("toolUse"));
  collector.agentSettled();
  expect(collector.tokensSnapshot().summary).toBe("idle · terminal completed");
  collector.agentStart();
  collector.toolResult({ isError: true, parentToolCallId: undefined });
  collector.agentEnd(end("toolUse"));
  collector.agentSettled();
  expect(collector.tokensSnapshot()).toMatchObject({ summary: "blocked", v2_attention: "failure:new", v2_terminal_overflow: "1" });
  expect(collector.projection().notices.map(({ kind }) => kind)).toEqual(["failed"]);
  collector.stop();
});

test("Todo provenance is stable and suppresses unregistered data; nested success and ignored safe error are admitted", () => {
  const collector = new Collector();
  const good = { ...todo([{ id: 1, status: "completed" }]), parentToolCallId: "nested" };
  collector.toolResult(good, null);
  expect(collector.snapshot()).toEqual({});
  collector.toolResult({ ...good, details: { ...good.details, error: "private irrelevant detail" } }, "owner-a");
  expect(collector.snapshot().todo).toEqual({ completed: 1, total: 1 });
  collector.toolResult(todo([{ id: 1, status: "pending" }]), "owner-b");
  collector.toolResult({ ...good, isError: true, details: { ...good.details, tasks: [] } }, "owner-a");
  expect(collector.snapshot().todo).toEqual({ completed: 1, total: 1 });
});

test("accepted retained state is quiet, native and V2 input merge at pending zero, and withdraw removes live state", async () => {
  const collector = new Collector();
  const consumer = createPresenceConsumer({ id: "pi-herdr-core-presence" })!;
  const emit = (name: string, wire: unknown) => {
    const accepted = consumer.accept(name, wire);
    if (accepted) collector.presence(accepted);
  };
  const ask = createPresenceProducer({ source: "interaction", emit })!;
  const worker = createPresenceProducer({ source: "subagent", emit })!;
  const counts = { running: 1_000_000, cancelling: 1_000_000, queued: 1_000_000, completed: 0, failed: 4, cancelled: 0, omitted: 0 };
  const waiting = { version: 2, source: "interaction", generation: 0, sequence: 1, state: "waiting",
    interaction: { kind: "ask_user", pending: 0 }, attention: { reason: "input_required", occurrence: "new" } };
  const base = { version: 2, source: "subagent", generation: 0 };
  try {
    expect(ask.activate() && worker.activate()).toBe(true);
    expect(ask.publishState(waiting)).toBe(true);
    expect(consumer.activate()).toBe(true);
    expect(collector.tokensSnapshot()).toMatchObject({ summary: "input · input 0", v2_interaction: "ask_user:0", v2_attention: "input_required:retained" });
    expect(collector.projection().notices).toEqual([]);
    expect(worker.publishState({ ...base, sequence: 1, state: "running", subagents: counts, progress: { completed: 123456, total: 1_000_000 } })).toBe(true);
    expect(collector.snapshot().todo).toBeUndefined();
    expect(collector.projection().todo).toBeUndefined();
    expect(Buffer.byteLength(collector.tokensSnapshot().summary)).toBeLessThanOrEqual(80);
    expect(collector.tokensSnapshot().summary.endsWith(" · input 0")).toBe(true);
    expect(ask.withdraw({ version: 2, source: "interaction", generation: 0, sequence: 2 })).toBe(true);
    collector.prompt(true);
    expect(collector.tokensSnapshot()).toMatchObject({ summary: "input", v2_attention: null, v2_interaction: null });
    expect(ask.publishState({ ...waiting, generation: 1, sequence: 3 })).toBe(true);
    collector.prompt(false);
    expect(collector.tokensSnapshot().v2_interaction).toBe("ask_user:0");
    expect(ask.withdraw({ version: 2, source: "interaction", generation: 1, sequence: 4 })).toBe(true);
    expect(collector.tokensSnapshot().v2_interaction).toBeNull();
    expect(collector.projection().notices.map(({ kind }) => kind)).toEqual(["input"]);
    expect(worker.publishState({ ...base, sequence: 2, state: "error", attention: { reason: "failure", occurrence: "new" } })).toBe(true);
    expect(worker.publishTerminal({ ...base, sequence: 3, eventId: 1, outcome: "failed" })).toBe(true);
    await Bun.sleep(15);
    expect(collector.projection().notices.map(({ kind }) => kind)).toEqual(["input", "failed"]);
    expect(collector.tokensSnapshot()).toMatchObject({ summary: "blocked", v2_attention: "failure:new", v2_terminals: "subagent:0:1:failed" });
    expect(worker.withdraw({ ...base, sequence: 4 })).toBe(true);
    expect(collector.tokensSnapshot()).toMatchObject({ summary: "idle · terminal failed", v2_attention: null, v2_terminals: "subagent:0:1:failed" });
  } finally {
    collector.stop();
    consumer.deactivate();
    worker.deactivate();
    ask.deactivate();
  }
});

test("terminal overflow, independent arrival order, expiration, and terminal replay tombstones", async () => {
  let changes = 0;
  const collector = new Collector(settings({ PI_HERDR_PRESENCE_FINAL_CLEAR_MS: "30" }), () => { changes += 1; });
  const consumer = createPresenceConsumer({ id: "pi-herdr-core-presence" })!;
  const emit = (name: string, wire: unknown) => {
    const accepted = consumer.accept(name, wire);
    if (accepted) collector.presence(accepted);
  };
  const pi = createPresenceProducer({ source: "pi", emit })!;
  const subagent = createPresenceProducer({ source: "subagent", emit })!;
  try {
    expect(pi.activate() && subagent.activate() && consumer.activate()).toBe(true);
    const p = { version: 2, source: "pi", generation: 0 };
    const s = { ...p, source: "subagent" };
    expect(subagent.publishTerminal({ ...s, sequence: 1, eventId: 3, outcome: "completed" })).toBe(true);
    expect(subagent.publishTerminal({ ...s, sequence: 2, eventId: 4, outcome: "completed" })).toBe(true);
    expect(subagent.publishTerminal({ ...s, sequence: 3, eventId: 8, outcome: "completed" })).toBe(true);
    expect(pi.publishTerminal({ ...p, sequence: 1, eventId: 2, outcome: "cancelled" })).toBe(true);
    expect(collector.tokensSnapshot()).toMatchObject({ summary: "idle · terminal cancelled", v2_terminal_overflow: "1",
      v2_terminals: "pi:0:2:cancelled,subagent:0:4:completed,subagent:0:8:completed" });
    expect(subagent.publishTerminal({ ...s, sequence: 4, eventId: 8, outcome: "failed" })).toBe(false);
    expect(collector.projection().notices).toEqual([]);
    await Bun.sleep(45);
    expect(changes).toBe(1);
    expect(collector.tokensSnapshot()).toMatchObject({ summary: "idle", v2_terminal_overflow: null, v2_terminals: null });
    expect(subagent.deactivate() && subagent.activate()).toBe(true);
    expect(subagent.publishTerminal({ ...s, sequence: 5, eventId: 8, outcome: "failed" })).toBe(true);
    expect(collector.tokensSnapshot().v2_terminals).toBeNull();
  } finally {
    collector.stop();
    consumer.deactivate();
    pi.deactivate();
    subagent.deactivate();
  }
});

test("policy controls quiet hints independently of semantic data", () => {
  for (const [policy, expected] of [
    ["errors", ["failed", "failed"]], ["background", ["completed", "failed", "failed"]],
    ["settled", ["completed", "failed", "failed"]], ["all", ["completed", "completed", "failed", "failed"]],
    ["disabled", []],
  ] as const) {
    const config = settings({ PI_HERDR_PRESENCE_NOTIFY_POLICY: policy });
    const collector = new Collector(config);
    const terminal = { version: 2 as const, source: "subagent" as const, generation: 0, sessionEpoch: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
    collector.presence({ ...terminal, eventId: 1, sequence: 1, outcome: "completed" });
    collector.agentStart();
    collector.agentSettled();
    collector.presence({ ...terminal, eventId: 2, sequence: 2, outcome: "failed" });
    collector.agentStart();
    collector.agentEnd({ messages: [{ role: "assistant", stopReason: "error" }] });
    collector.agentSettled();
    expect(collector.projection().notices.map(({ kind }) => kind)).toEqual([...expected]);
    expect(collector.projection().tokens?.summary).toBe("blocked");
    collector.stop();
  }
  const quiet = new Collector(settings({ PI_HERDR_PRESENCE_NOTIFICATIONS: " OFF ", PI_HERDR_PRESENCE_METADATA: "false" }));
  quiet.prompt(true);
  expect(quiet.projection().notices).toEqual([]);
  expect(quiet.projection().tokens).toBeUndefined();
  quiet.stop();
});

test("the non-polling long-run threshold pauses during input and survives continuation", async () => {
  const config = settings({ PI_HERDR_PRESENCE_NOTIFY_POLICY: "background" });
  const collector = new Collector({ ...config, longRunningMs: 65 });
  try {
    collector.agentStart();
    collector.prompt(true);
    await Bun.sleep(75);
    expect(collector.projection().notices.map(({ kind }) => kind)).toEqual(["input"]);
    collector.prompt(false);
    collector.agentEnd({ messages: [{ role: "assistant", stopReason: "stop" }] });
    collector.agentStart();
    await Bun.sleep(85);
    expect(collector.projection().notices.map(({ kind }) => kind)).toEqual(["input", "running"]);
    collector.agentSettled(true);
    expect(collector.projection().notices.map(({ kind }) => kind)).toEqual(["input", "running"]);
  } finally { collector.stop(); }
});

test("nearby input suppresses only state failures in either order; distinct terminal failures stay eligible", async () => {
  for (const inputFirst of [true, false]) {
    const collector = new Collector();
    try {
      const base = { version: 2 as const, source: "subagent" as const, generation: 0, sessionEpoch: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
      if (inputFirst) collector.prompt(true);
      collector.presence({ ...base, sequence: 1, state: "error", attention: { reason: "failure", occurrence: "new" } });
      if (!inputFirst) collector.prompt(true);
      await Bun.sleep(20);
      expect(collector.projection().notices.map(({ kind }) => kind)).toEqual(["input"]);
      collector.presence({ ...base, sequence: 2, eventId: 1, outcome: "failed" });
      collector.presence({ ...base, sequence: 3, eventId: 2, outcome: "failed" });
      expect(collector.projection().notices.map(({ kind }) => kind)).toEqual(["input", "failed", "failed"]);
    } finally { collector.stop(); }
  }
});

test("an independent failure survives a quick recovery or withdrawal", async () => {
  for (const withdraw of [true, false]) {
    const collector = new Collector();
    try {
      const base = { version: 2 as const, source: "subagent" as const, generation: 0, sessionEpoch: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
      collector.presence({ ...base, sequence: 1, state: "error", attention: { reason: "failure", occurrence: "new" } });
      collector.presence(withdraw ? { ...base, sequence: 2 } : { ...base, sequence: 2, state: "running" });
      await Bun.sleep(25);
      expect(collector.projection().notices.map(({ kind }) => kind)).toEqual(["failed"]);
    } finally { collector.stop(); }
  }
});
