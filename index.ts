import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPresenceConsumer, EVENT_NAMES, type PresenceConsumerHandle } from "@pi/presence";
import { extensionIdentity } from "./src/protocol.ts";
import { ownTerminal } from "./src/rpc.ts";
import { CorePresenceSession } from "./src/session.ts";
import { settings } from "./src/notifications.ts";

/** The registered tool must be unambiguous; only its bounded provenance key is retained. */
function todoOwner(pi: ExtensionAPI): string | undefined {
  try {
    const tools = pi.getAllTools();
    if (tools.length > 256) return;
    const matches = tools.filter((tool) => tool.name === "todo");
    if (matches.length !== 1) return;
    const source = matches[0].sourceInfo;
    const fields = [source.path, source.source, source.scope, source.origin];
    if (fields.every((part) => typeof part === "string" && part.length > 0 && part.length <= 4096)) return JSON.stringify(fields);
  } catch { /* No trusted Todo provenance. */ }
}

function updateContext(session: CorePresenceSession, ctx: ExtensionContext): void {
  try { session.collector.context(ctx.getContextUsage()); } catch { /* Observer-only. */ }
}

export default function piHerdrCorePresence(pi: ExtensionAPI): void {
  let current: {
    manager: ExtensionContext["sessionManager"];
    id: string;
    session: CorePresenceSession;
    consumer?: PresenceConsumerHandle;
  } | undefined;
  let cleanup: Promise<void> = Promise.resolve();

  function sessionFor(ctx: ExtensionContext) {
    if (ctx.mode === "tui" && current?.manager === ctx.sessionManager && current.id === ctx.sessionManager.getSessionId()) return current.session;
  }

  function stop() {
    const owner = current;
    current = undefined;
    if (!owner) return cleanup;
    owner.consumer?.deactivate();
    const stopped = owner.session.stop();
    cleanup = Promise.all([cleanup, stopped]).then(() => {});
    return cleanup;
  }

  for (const name of [EVENT_NAMES.state, EVENT_NAMES.terminal, EVENT_NAMES.withdraw]) {
    pi.events.on(name, (value) => {
      const owner = current;
      if (!owner || owner.id !== owner.manager.getSessionId()) return;
      const event = owner.consumer?.accept(name, value);
      if (!event || current !== owner) return;
      // The registry marks replayed attention retained and never replays terminal events.
      owner.session.collector.presence(event);
      owner.session.refresh();
    });
  }

  pi.on("session_start", (_event, ctx) => {
    const previous = stop();
    const config = settings(process.env);
    const identity = extensionIdentity(ctx.mode, !!process.stdin.isTTY && !!process.stdout.isTTY, process.env);
    if (!config.enabled || !identity || (!config.metadata && !config.notify("input", true))) return;
    const session = new CorePresenceSession(identity.terminal, process.pid, ownTerminal(identity), (osc) => {
      if (process.stdout.writable) process.stdout.write(osc);
    }, config);
    const owner: NonNullable<typeof current> = { manager: ctx.sessionManager, id: ctx.sessionManager.getSessionId(), session };
    current = owner;
    updateContext(session, ctx);
    void previous.then(() => {
      if (current !== owner) return;
      return session.start(() => {
        if (current !== owner) return;
        owner.consumer = createPresenceConsumer({ id: "pi-herdr-core-presence" });
        if (!owner.consumer?.activate((name, payload) => pi.events.emit(name, payload))) owner.consumer = undefined;
      });
    });
  });
  pi.on("session_shutdown", (_event, ctx) => {
    if (current?.manager === ctx.sessionManager) return stop();
  });
  pi.on("agent_start", (_event, ctx) => {
    const session = sessionFor(ctx);
    if (!session) return;
    session.collector.agentStart();
    updateContext(session, ctx);
    session.refresh();
  });
  pi.on("agent_end", (event, ctx) => sessionFor(ctx)?.collector.agentEnd(event));
  pi.on("agent_settled", (event, ctx) => {
    const session = sessionFor(ctx);
    if (!session || ctx.isIdle() === false) return;
    session.collector.agentSettled(event.aborted === true);
    updateContext(session, ctx);
    session.refresh();
  });
  pi.on("message_end", (event, ctx) => {
    const session = sessionFor(ctx);
    if (!session) return;
    session.collector.message(event.message);
    updateContext(session, ctx);
    session.refresh();
  });
  pi.on("tool_result", (event, ctx) => {
    const session = sessionFor(ctx);
    if (!session) return;
    const owner = event.toolName === "todo" ? todoOwner(pi) : undefined;
    session.collector.toolResult(event, owner ?? null);
    session.refresh();
  });
  pi.on("ui_prompt_start", (_event, ctx) => {
    const session = sessionFor(ctx);
    session?.collector.prompt(true);
    session?.refresh();
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    const session = sessionFor(ctx);
    session?.collector.prompt(false);
    session?.refresh();
  });
  function refreshContext(ctx: ExtensionContext): void {
    const session = sessionFor(ctx);
    if (!session) return;
    updateContext(session, ctx);
    session.refresh();
  }
  pi.on("turn_start", (_event, ctx) => refreshContext(ctx));
  pi.on("model_select", (_event, ctx) => refreshContext(ctx));
  pi.on("session_compact", (_event, ctx) => refreshContext(ctx));
  pi.on("session_tree", (_event, ctx) => {
    const session = sessionFor(ctx);
    if (!session) return;
    session.collector.clearTodo();
    updateContext(session, ctx);
    session.refresh();
  });
}
