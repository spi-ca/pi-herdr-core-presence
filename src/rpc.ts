import { createConnection } from "node:net";
import { LABEL, object, type Identity } from "./protocol.ts";

export const MAX_LIST_BYTES = 2 * 1024 * 1024;
const SOCKET_REPLY_BYTES = 128 * 1024;
const SOCKET_DEADLINE_MS = 400;

export type CoreMethod = "terminal.get" | "terminal.label" | "terminal.list";
export function rpcRequest(method: CoreMethod, params: object): string {
  return `${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`;
}

/** Single newline-delimited response, copied into a fixed-size buffer at most once. */
export class RpcReply {
  private readonly data: Buffer;
  private length = 0;

  constructor(limit: number) {
    this.data = Buffer.allocUnsafe(limit);
  }

  read(chunk: Buffer): { result: unknown } | undefined {
    const newline = chunk.indexOf(0x0a);
    const end = newline === -1 ? chunk.length : newline;
    if (end > this.data.length - this.length) throw new Error("Core reply too large");
    chunk.copy(this.data, this.length, 0, end);
    this.length += end;
    if (newline === -1) return;
    const json = new TextDecoder("utf-8", { fatal: true }).decode(this.data.subarray(0, this.length));
    const reply = object(JSON.parse(json));
    if (reply?.jsonrpc !== "2.0" || reply.id !== 1 || Object.hasOwn(reply, "error") || !Object.hasOwn(reply, "result")) {
      throw new Error("Invalid Core reply");
    }
    return { result: reply.result };
  }
}

function socketRequest(path: string, message: string, deadline: number, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const reply = new RpcReply(SOCKET_REPLY_BYTES);
    const socket = createConnection({ path });
    const timer = setTimeout(() => finish(), deadline);
    function abort() { finish(); }
    function finish(result?: unknown) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      socket.destroy();
      resolve(result);
    }
    signal?.addEventListener("abort", abort, { once: true });
    socket.once("connect", () => socket.write(message));
    socket.on("error", () => finish());
    socket.once("close", () => finish());
    socket.on("data", (chunk: Buffer) => {
      try {
        const next = reply.read(chunk);
        if (next) finish(next.result);
      } catch { finish(); }
    });
  });
}

export type OwnTerminal = {
  get: (signal?: AbortSignal) => Promise<unknown>;
  label: (value: string) => Promise<unknown>;
};

/** The extension cannot address a remote terminal, choose another label, or open a Core stream. */
export function ownTerminal(identity: Identity, deadline = SOCKET_DEADLINE_MS): OwnTerminal {
  const { socket, terminal } = identity;
  return {
    get: (signal) => socketRequest(socket, rpcRequest("terminal.get", { terminal }), deadline, signal),
    label: (value) => socketRequest(socket, rpcRequest("terminal.label", { terminal, labels: { [LABEL]: value } }), deadline),
  };
}
