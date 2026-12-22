import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Collector } from "./collector.ts";
import { childOsc, hasWitness, LABEL, managedProcess, nativePiState, object } from "./protocol.ts";
import { settings, type Settings } from "./notifications.ts";
import type { OwnTerminal } from "./rpc.ts";
import { encodeLabel, labelData } from "./summary.ts";

/** One in-flight write and one latest desired value; no polling/retry loop. */
export class LatestLabel {
  private desired?: string;
  private attempted?: string;
  private inFlight?: Promise<void>;
  private stopped = false;

  constructor(private readonly send: (value: string) => Promise<void>) {}

  set(value: string): void {
    if (this.stopped || value === this.desired) return;
    this.desired = value;
    this.drain();
  }

  stop(): Promise<void> | undefined {
    this.stopped = true;
    return this.inFlight;
  }

  private drain(): void {
    if (this.stopped || this.inFlight || this.desired === this.attempted) return;
    this.inFlight = Promise.resolve().then(() => {
      const value = this.desired;
      if (this.stopped || value === undefined || value === this.attempted) return;
      this.attempted = value;
      return this.send(value);
    }).catch(() => { /* Best effort; future distinct values can still be sent. */ }).finally(() => {
      this.inFlight = undefined;
      this.drain();
    });
  }
}

export class CorePresenceSession {
  readonly collector: Collector;
  private readonly nonce = randomBytes(16).toString("hex");
  private readonly abort = new AbortController();
  private writer?: LatestLabel;
  private markerWritten = false;
  private cleanup?: Promise<void>;

  constructor(
    private readonly terminal: string,
    private readonly pid: number,
    private readonly client: OwnTerminal,
    private readonly writeOsc: (value: string) => void,
    config: Settings = settings(),
  ) {
    this.collector = new Collector(config, () => this.refresh());
  }

  async start(onReady?: () => void): Promise<void> {
    const signal = this.abort.signal;
    try {
      // A child report sets Core's `reported` bit. Do not affect native waits
      // unless Pi itself has already reported to this Core.
      let hasNativeStatus = false;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const first = await this.client.get(signal);
        if (signal.aborted || !managedProcess(first, this.terminal, this.pid)) return;
        if (nativePiState(object(first))) { hasNativeStatus = true; break; }
        if (attempt < 7) await delay(50, undefined, { signal });
      }
      if (!hasNativeStatus || signal.aborted) return;
      this.writeOsc(childOsc(this.nonce));
      this.markerWritten = true;
      // OSC travels through the PTY; a JSON-RPC read may beat it to Core. Require
      // the round trip before making any label writes, without a recurring timer.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const row = await this.client.get(signal);
        if (signal.aborted || !managedProcess(row, this.terminal, this.pid)) return;
        if (hasWitness(row, this.nonce)) {
          this.writer = new LatestLabel(async (value) => {
            const latest = await this.client.get(signal);
            if (signal.aborted || latest === undefined) return;
            if (!managedProcess(latest, this.terminal, this.pid) || !hasWitness(latest, this.nonce)) {
              // Core or Pi has cleared the child. Stop emitting metadata for
              // this incarnation rather than racing a detached/other owner.
              void this.writer?.stop();
              return;
            }
            await this.client.label(value);
          });
          onReady?.();
          this.refresh();
          return;
        }
        if (attempt < 4) await delay(25, undefined, { signal });
      }
    } catch { /* Observer failure is silent. */ }
  }

  refresh(): void {
    this.writer?.set(encodeLabel(this.nonce, this.collector.projection()));
  }

  stop(): Promise<void> {
    if (this.cleanup) return this.cleanup;
    this.collector.stop();
    this.abort.abort();
    const writer = this.writer;
    this.writer = undefined;
    const pending = writer?.stop();
    this.cleanup = this.clearOwnedState(pending).catch(() => {});
    return this.cleanup;
  }

  private async clearOwnedState(pending?: Promise<void>): Promise<void> {
    if (!this.markerWritten) return;
    await pending;
    const row = await this.client.get();
    // Never clear a label written for another process/session.
    if (!managedProcess(row, this.terminal, this.pid)) return;
    if (hasWitness(row, this.nonce)) {
      try { this.writeOsc(childOsc(this.nonce, true)); } catch { /* TTY already gone. */ }
    }
    const own = labelData(object(object(row)?.labels)?.[LABEL]);
    if (own?.nonce === this.nonce) await this.client.label("");
  }
}
