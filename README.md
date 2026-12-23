# Pi presence for Herdr Core

Pi **1.8.0** (locked development baseline) or **1.11.0** (separate compatibility CI), Herdr Core **0.1.23** (`herdr-core` / `hc`), and Bun ≥1.4.2 on Unix. The extension publishes bounded presence data to Core's local Unix socket. Pi still owns its native root OSC 7501 status and OSC 7577 resume command. This package does not send notifications, install a client, start a server, or run a background process.

## Run and inspect

Install with `pi install git:github.com/spi-ca/pi-herdr-core-presence`. For a source checkout instead:

```sh
bun install --frozen-lockfile --ignore-scripts
mise exec -- herdr-core run --bg --keep -- pi -e "$PWD/index.ts"
bun run list
bun run list --groups
bun run attach t1          # substitute the address from the list
bun run attach workbox/t1  # a configured remote Core
```

Start Pi directly as Core's managed program, or replace an existing Core shell with `exec pi -e /absolute/path/to/pi-herdr-core-presence/index.ts`. A subprocess of a surviving shell, RPC/print/JSON, or a managed Pi Subagent child does not publish. Publication requires a TUI and a native Pi root report (`PI_PROGRAM_STATUS=0` disables it); an absent root during the bounded startup probe disables publication. Legacy `HERDR_*` variables alone do not activate it. Loading with `-e` does not install the package in Pi settings.

`list` retains `address`, `attach`, native `status`, native `attention` for `blocked`/`error`, and the optional numeric `summary`. It adds `tokens`, optional `presenceAttention` for derived input/failure/block, and recent `notifications` when available. For either kind of attention:

```sh
bun run list | jq -r '.[] | select(.attention or .presenceAttention) | [(.attention // .presenceAttention), .address, .attach] | @tsv'
```

`list --groups` uses the current Core `parent` links, including machine-qualified links, to summarize direct live children of live parents. It returns each parent with its children and `childCounts` (`working`, `idle`, `attention`, `unknown`) when at least one member is native Pi. Only a group with exactly one live Pi member gets `main_summary`; there is no lease, polling, or inference about disconnected machines, finished children, absent parents, or view layouts. A Pi group's V2 job counts are independent from Core child-terminal counts.

List and attach resolve `herdr-core` or `hc` on `PATH` (falling back to `mise exec -- herdr-core`) and honor `HC_SOCKET`, then the inherited Core socket, then Core's standard selection. List reads `terminal.list` once over `hc connect` (the built-in `ls --json` omits labels and child records). Core's own CLI can start its configured server on demand; the extension does not.

## Data contract

The `pi-herdr-core-presence.v2` terminal label is JSON (maximum 2 KiB at the reader). A conforming reader requires a live PID, native Pi root report, and the exact `{ "state": "idle" }` witness in `records["pi-herdr-core-presence/" + nonce]`. The witness uses a random per-session ID, with **no** app, message, title, or progress. The label is never sufficient on its own: Core clears child records on process loss, including `--keep` recovery even if Core retains the old label and reuses the terminal address or PID. Core 0.1.23's public schema does not expose its private process start generation (`program_started_ms`); `created_ms` belongs to the terminal and `status_ms` is a changing wall-clock status timestamp. The extension writes only for its matched managed PID and current witness; cleanup targets only its exact witness and owned label. After a native root clear (for example, an external editor or suspension) the label stays hidden until a new session or `/reload`. It is not restored by a heartbeat. Earlier v1 labels are not admitted by this reader.

When enabled, `tokens` contains exactly these ten keys (unavailable values are `null` except `summary`):

| Token | Value |
| --- | --- |
| `summary` | Fixed `working`, `idle`, `blocked` or `input`, with optional bounded progress, running/stopping/queued counts, `input N`, or the latest `terminal completed/failed/cancelled`; maximum 80 UTF-8 bytes. Input and blocked/failure take precedence over the terminal suffix. |
| `v2_progress` | `completed/total`, choosing Todo, then Subagent, then Pi progress. |
| `v2_attention` | `input_required`, `failure` or `blocked` with `:new` or `:retained`. Historical failed counts alone are not attention. |
| `v2_interaction` | `ask_user:N`; `ask_user:0` is a valid wait. Native-only prompts use `summary: "input"` and do not populate this token. |
| `v2_subagents` | Seven counts: running, cancelling, queued, completed, failed, cancelled, omitted. |
| `v2_terminals`, `v2_terminal_overflow` | Canonical V2 batch (up to three newest records fitting 80 bytes) and the omitted-record count; both clear with the terminal suffix. Withdrawal removes source state but not its already observed transient terminals. |
| `tokens`, `cost`, `context` | Bounded decimal run token count, USD cost, and context percentage. The CLI's older numeric `summary` still uses cost in millionths of a dollar and rounds context to a percentage. |

Pi settles a result only at `agent_settled`, not at a retry/continuation `agent_end`. Cancellation is quiet and overrides earlier candidates. A top-level failed tool result is only a fallback when the final assistant has no explicit outcome. Successful nested Todo snapshots may update progress; nested tool failures do not signal a failed parent. No prompts, task text, error details, session names, working directories, or commands are written to the label or printed by `list`.

`notices` in the raw label is bounded recent notification data: `{id, kind, expiresAt}` (Unix milliseconds), not a dispatch or delivery log. Core clients can read `terminal.list`/`terminal.get` or observe `labels` events with `events.subscribe` and join them to the current terminal's lifecycle and status records. Consumers must validate the witness, ignore expired data, and deduplicate per witness incarnation and notice ID; `list` exposes an opaque dedupe `key` and maps closed event kinds to fixed text and sound hints. Old history in a snapshot is not a new notification. Remotes need synchronized clocks for expiry. Both native and V2 input share one notification lifecycle; replay is quiet; adjacent state/terminal failure representations are correlated within 100 ms. Publication is best-effort and coalesced, so clients must not treat the label as reliable delivery. The extension never plays sounds or sends OS, Core, or terminal notifications.

| Setting (`PI_HERDR_PRESENCE_…`) | Default | Effect |
| --- | --- | --- |
| `ENABLED` | `true` | Set `false` to disable. `MODE=disabled` also disables this observer. |
| `METADATA` | `true` | Set `false` to withhold the ten tokens, without changing notification policy. |
| `FINAL_CLEAR_MS` | `1500` | Terminal token retention, `0`–`60000`; zero hides the terminal tokens entirely. |
| `NOTIFICATIONS` | `true` | Set `false` to withhold notification data. |
| `NOTIFY_POLICY` | `errors` | `errors` includes new input, blocked and failure. `background` adds external completion and local long runs; `settled` adds local completion; `all` adds both. `disabled` publishes no notification hints. |
| `LONG_RUNNING_MS` | `30000` | `1000`–`300000`, counts only an active Pi turn's derived working time, pausing during input/block/failure. |

The numeric `summary.todo` is only from Todo. The general `v2_progress` can also come from Subagent or Pi.

The pinned `@pi/presence` V2 registry uses the dedicated `pi-herdr-core-presence` ID. Update all loaded Presence packages together for ABI 5 and restart Pi. If another extension claims it, local Pi lifecycle, usage and observed Todo data still work, but V2 aggregates are unavailable. This package does not change Subagent's terminal backend, configure splits, or route through legacy `herdr-pane`.

## Client behavior and compatibility

The extension does not change native Core status or update any client's settings. The package CLI always reads native root attention independently of the label. Herdr App and [xxb/hct](https://github.com/xxb/herdr-tui/blob/a0049e01172921f83bfc5dfc9c9f7111b4d3e27f/src/model.rs) do not render this label. [followcat/hc-tui v0.1.51](https://github.com/followcat/hc-tui/blob/c29178a60c2d1e18f7ea836e950819f526117dac/crates/hc-tui/src/project.rs#L115-L144) has a known presentation limitation: its agent row prefers a recognized idle child over a root `error` that it maps to unknown. The presence witness carries no display text or app to leak into that row, but the old client still may show idle; Core and the package CLI continue to show `error`. Core 0.1.23 supports no neutral persistent OSC record: an unknown state is ignored and `clear` removes the record.

Core owns `--keep` recovery. Its recovery can resume Pi via native OSC 7577 or leave a fresh shell; reopen the conversation with `pi --session <id-or-path>` if needed. A fresh shell will not display the lost Pi process's label.

## Development

Run `bun run ci` for typechecking and unit tests, including a fake Unix socket; inspect package contents with `bun pm pack --dry-run`. Use an isolated `HC_SESSION`/`HC_SOCKET` and scratch Pi agent directory for live tests, never real approvals. Two isolated cores routed through `machine add --via` can exercise remote rows without a remote host.
