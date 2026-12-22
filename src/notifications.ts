export const NOTICES = {
  input: { title: "Pi · ? Waiting for input", body: "Pi · ? Waiting for input", sound: "request", actionable: true },
  blocked: { title: "Pi · ! Blocked", body: "A Pi task is blocked", sound: "request", actionable: true },
  failed: { title: "Pi · ✗ Failed", body: "A Pi task failed", sound: "request", actionable: true },
  completed: { title: "Pi · ✓ Completed", body: "Pi · ✓ Completed", sound: "done", actionable: false },
  running: { title: "Pi · ▶ Still running", body: "A Pi task is still running", sound: "none", actionable: false },
} as const;
export type NoticeKind = keyof typeof NOTICES;
export type Notice = { id: number; kind: NoticeKind; expiresAt: number };
const POLICIES = ["errors", "background", "settled", "all", "disabled"] as const;
export const NOTICE_TTL = 60_000;
export const MAX_NOTICES = 8;
const MAX_FUTURE_SKEW = 5_000;
export type Settings = { notify: (kind: NoticeKind, local: boolean) => boolean; finalClearMs: number; longRunningMs: number; metadata: boolean; enabled: boolean };

export function settings(env: NodeJS.ProcessEnv = {}): Settings {
  const setting = (key: string) => env[`PI_HERDR_PRESENCE_${key}`]?.trim().toLowerCase();
  const off = (key: string) => ["0", "false", "no", "off"].includes(setting(key) ?? "");
  function duration(key: string, fallback: number, min: number, max: number): number {
    const value = setting(key);
    const number = Number(value);
    return value && /^\d+$/.test(value) && number >= min && number <= max ? number : fallback;
  }
  const policy = POLICIES.find((candidate) => candidate === setting("NOTIFY_POLICY")) ?? "errors";
  const muted = off("NOTIFICATIONS") || policy === "disabled";
  return {
    enabled: !off("ENABLED") && setting("MODE") !== "disabled",
    metadata: !off("METADATA"),
    finalClearMs: duration("FINAL_CLEAR_MS", 1500, 0, 60_000),
    longRunningMs: duration("LONG_RUNNING_MS", 30_000, 1000, 300_000),
    notify(kind, local) {
      if (muted) return false;
      if (kind === "input" || kind === "failed" || kind === "blocked") return true;
      if (policy === "all") return true;
      if (policy === "background") return kind === "running" ? local : !local;
      return policy === "settled" && kind === "completed" && local;
    },
  };
}

export function isFreshDeadline(deadline: unknown, now: number, ttl: number): deadline is number {
  return typeof deadline === "number" && Number.isSafeInteger(deadline)
    && deadline > now && deadline <= now + ttl + MAX_FUTURE_SKEW;
}

/** Recent bounded hints, not a delivery log. Rate slots are independent of the retained ring. */
export class NoticeHistory {
  private entries: Notice[] = [];
  private rate: number[] = [];
  private readonly first = new Set<NoticeKind>();
  private id = 0;

  constructor(private readonly policy: Settings["notify"]) {}

  add(kind: NoticeKind, local: boolean, now: number): Notice | undefined {
    if (!this.policy(kind, local) || this.id === Number.MAX_SAFE_INTEGER) return;
    this.rate = this.rate.filter((deadline) => deadline > now);
    const actionable = kind === "input" || kind === "blocked" || kind === "failed";
    if (actionable && !this.first.has(kind)) this.first.add(kind);
    else {
      if (this.rate.length >= MAX_NOTICES) return;
      this.rate.push(now + NOTICE_TTL);
    }
    const notice = { id: ++this.id, kind, expiresAt: now + NOTICE_TTL };
    this.entries = [...this.snapshot(now), notice].slice(-MAX_NOTICES);
    return notice;
  }

  snapshot(now: number): Notice[] { return this.entries.filter((entry) => isFreshDeadline(entry.expiresAt, now, NOTICE_TTL)); }
}
