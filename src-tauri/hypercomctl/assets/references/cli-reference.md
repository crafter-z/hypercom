# `hypercomctl` CLI Reference

```text
hypercomctl [--host NAME | --profile NAME] [--format text|json|ndjson] <COMMAND>
```

## Global Options

- `--host NAME` — Local IPC endpoint name (default `"default"` or `$HYPERCOM_HOST_ENDPOINT`). Mutually exclusive with `--profile`.
- `--profile NAME` — Paired remote HyperCom TLS 1.3 profile. Mutually exclusive with `--host`.
- `--format text|json|ndjson` — Output format (default `text`). Errors print JSON `{"code": ..., "message": ...}` to stderr when `json` or `ndjson` is selected.
- `-h, --help` — Show help.
- `-V, --version` — Show version.

## Exit Codes

| Code | Meaning |
|---|---|
| `0` | Success (or `doctor` when host is reachable) |
| `1` | Internal / I/O / output / child spawn error (`output_error`, `broken_pipe`, `internal_error`, `outcome_unknown`, `profile_io`, `spawn_failed`, `artifact_io`) |
| `2` | Usage or argument validation error (`usage`) |
| `3` | Host unreachable or transport trust/version mismatch (`host_unavailable`, `pin_mismatch`, `protocol_mismatch`) |
| `4` | Host domain rejection or failed plugin job (`forbidden`, `stale_generation`, `port_busy`, `not_connected`, etc.) |
| `5` | Expect or tail idle timeout (`expect_timeout`, `idle_timeout`, `timeout`) |

---

## Core Serial Commands

- **`ping` | `info`** — Check host connectivity and show `hostId`, `endpoint`, capabilities, `activeLoansCount`, and remote listener status.
- **`ports`** — List all visible local and connected remote (`remote::<profile>::<port>`) ports with `status`, `generation`, `baudRate`, USB info, and active `loan`.
- **`status <PORT>`** — Show detailed `PortSnapshotDto` for a single port.
- **`open <PORT>`** — Open a port.
  - Options: `[--baud N] [--data-bits 5..8] [--parity none|odd|even] [--stop-bits 1|2] [--handshake none|xonxoff|rtscts] [--dtr on|off] [--rts on|off] [--generation N]`
- **`close <PORT> [--generation N]`** — Close a port.
- **`set-params <PORT> [OPTIONS] [--generation N]`** — Update framing/line parameters on a port (requires at least one parameter flag from `open`).
- **`flow <PORT> [--dtr on|off] [--rts on|off] [--pulse-dtr DUR] [--pulse-rts DUR] [--generation N]`** — Set DTR/RTS lines and/or pulse them (`1ms..=10s`, toggles relative to the baseline line state and restores afterward). Requires at least one of `--dtr`, `--rts`, `--pulse-dtr`, `--pulse-rts`.
- **`send <PORT> (--text TEXT | --hex HEX | --stdin | --file PATH) [--eol none|lf|cr|crlf] [--source NAME] [--generation N]`** — Send `1..=65536` bytes. `--hex` requires an even number of hex digits (whitespace allowed) and cannot combine with `--eol`.
- **`request <PORT> (--text TEXT | --hex HEX | --stdin | --file PATH) [--eol ...] (--expect-line LINE | --expect-text TEXT | --expect-hex HEX) [--timeout 3s] [--source NAME] [--generation N]`** — Atomically pre-register an expect pattern, transmit bytes, and wait up to `--timeout` (`1ms..=60s`, default `3s`).
- **`tail <PORT> [--recent N | --after SEQ] [--count N] [--idle-timeout DUR]`** — Stream live `rx`/`tx`/`status`/`loan`/`note` events (`ndjson` recommended for automation). `--recent` and `--after` are mutually exclusive.
- **`note <PORT> --text TEXT [--source NAME]`** — Insert a visible `[NOTE]` line into the HyperCom terminal view.
- **`send-file <PORT> (--file PATH | --artifact ID) [--chunk-size N] [--delay DUR] [--generation N] [--wait]`** — Stream files larger than 64 KiB (up to 100 MiB) directly over an open serial port (local `--file` on local ports, or uploaded `--artifact` on local/remote ports; chunk size `1..=1048576` bytes, inter-chunk delay `0..=60s`).
- **`send-file status <PORT> <TRANSFER_ID>`** — Poll progress/state of a streamed serial file transfer.
- **`send-file cancel <PORT> <TRANSFER_ID>`** — Cancel an active streamed serial file transfer.

## Configuration, Logs, Diagnostics & Workspace UI Commands

- **`config get`** — Print host `configPath`, current `revision`, and full `config.json` settings/entities.
- **`config patch (--json JSON | --file PATH) [--revision N] [--replace]`** — Apply RFC 7396 merge patch (or full replacement with `--replace`) through `ConfigManager`, clamping bounds, syncing runtime loggers, pushing live `config:updated` to the GUI, and guarding `pluginConfigs`.
- **`config set-entity <KIND> (--json JSON | --file PATH) [--revision N]`** — Create/upsert one entity in `sendCommandSets`, `highlightRuleSets`, `protocolTemplates`, `triggerRules`, `portPresets`, `portToolConfigs`, `portGroups`, or `portMeta` (auto-generates UUID when `id` is empty/omitted; `portMeta` keys by `portId`).
- **`config delete-entity <KIND> <ID> [--revision N]`** — Delete one entity by `id` (or `portId` for `portMeta`).
- **`logs list [<PORT>]`** — List persisted serial log files in the host log directory (optionally filtered by local or `remote::<profile>::<port>`).
- **`logs read <PATH> [--target local|remote::<PROFILE>] [--offset N | --tail N] [--max-bytes N]`** — Read a bounded slice (default 64 KiB, max 512 KiB) of a persisted serial log file (`offset` and `tail` are mutually exclusive).
- **`logs start <PORT>`** / **`logs stop <PORT>`** — Start or stop/flush disk log recording for a port.
- **`diag read [--limit N]`** / **`diag clear`** — Read trailing lines (`1..=20000`, default 2000) or clear HyperCom's own diagnostic log (`hypercom-debug.log`).
- **`sim on | off`** — Toggle development virtual simulation serial ports (`SIM:Loopback` / `SIM:Loopback2`; dev builds only).
- **`ui state`** — Inspect live HyperCom GUI workspace state (active tab/port, open tabs, port aliases/meta, active cyclic send loops).
- **`ui focus <PORT> [--open]`** — Focus (and optionally open) a serial port tab in the live HyperCom workspace.
- **`cmdset run <SET_ID> [--port PORT]`** — Start a saved `SendCommandSet` (one-shot or cyclic) on `<PORT>` (or the active tab port).
- **`cmdset stop [<PORT>]`** — Stop an active cyclic send loop on `<PORT>` (or the active tab port).

## Exclusive Port Loan Commands

- **`loan <PORT> [--holder NAME] [--reason TEXT] [--ttl 60s] [--no-reopen] [--generation N] -- <CMD> [ARGS...]`** — Acquire a connection-bound exclusive loan, substitute `{port}` in `[ARGS...]` with `<PORT>`, inject `HYPERCOM_PORT`, `HYPERCOM_LEASE_ID`, and `HYPERCOM_TARGET` into the child environment, heartbeat the lease while `<CMD>` runs, and release (auto-reopening unless `--no-reopen`) on exit or Ctrl-C.
- **`loan acquire <PORT> [--holder NAME] [--reason TEXT] [--ttl 60s] [--no-reopen] [--generation N]`** — Acquire a manual (non-connection-bound) lease.
- **`loan heartbeat <LEASE_ID> [--ttl 60s]`** — Extend lease TTL.
- **`loan release <LEASE_ID> [--reopen | --no-reopen]`** — Release lease and optionally override reopen behavior.
- **`loan reclaim <PORT>`** — Force-reclaim an active lease on `<PORT>`.
- **`loan list`** — List all active port loans.

## Plugin & Artifact Commands

- **`plugin list`** — List available local and remote plugin tools.
- **`plugin call <PLUGIN_ID> <TOOL> [--target local|remote::<PROFILE>] [--args JSON] [--artifact ID]... [--timeout DUR] [--wait]`** — Invoke a plugin tool; with `--wait`, poll async jobs until terminal state (`completed` exits `0`, `failed`/`cancelled` exits `4`).
- **`plugin job <JOB_ID> [--target local|remote::<PROFILE>] [--after SEQ] [--follow]`** — Poll or stream events from an async job.
- **`plugin cancel <JOB_ID> [--target local|remote::<PROFILE>]`** — Cancel a running async job.
- **`artifact upload <FILE_PATH> [--target local|remote::<PROFILE>] [--name NAME] [--ttl 30m]`** — Stream a file with SHA-256 verification and return an `artifactId`.

## Remote TLS 1.3 Collaboration Commands

- **`remote status`** — Show local remote-host listener status, endpoint, `serverId`, and `certificateSha256`.
- **`remote start --listen <IP:PORT> [--advertise <HOST:PORT>]`** — Start the TLS 1.3 remote listener.
- **`remote stop`** — Stop the remote listener.
- **`remote invite --label NAME --port <PORT>... [--role observe|write|control] [--allow-loan] [--device-plugins] [--ttl SECS]`** — Create a one-time pairing invite JSON.
- **`remote clients`** — List paired remote clients.
- **`remote revoke --client-id <ID>`** — Revoke a paired client.
- **`remote pair --profile <NAME> [--invite-file <PATH>]`** — Pair with a remote invite (reads `--invite-file` or piped stdin) and store profile locally.
- **`remote profiles`** — List locally saved remote profiles.
- **`remote check --profile <NAME>`** — Test pinned TLS 1.3 connection to a saved profile.
- **`remote forget --profile <NAME>`** — Remove a saved profile locally.

## MCP, Skill Kit, PATH & Diagnostics

- **`mcp`** — Run the JSON-RPC 2.0 stdio MCP server (respects global `--host` / `--profile`).
- **`mcp config [--client generic|cursor|claude|codex|antigravity] [--abs-path]`** — Print ready-to-paste JSON or TOML (`codex`) MCP client configuration; preserves explicit global `--host` or `--profile`.
- **`skill export <DIR> [--include-bin] [--abs-path]`** — Export the `hypercom-serial` Agent Skill, `mcp-configs/*`, `scripts/install.*`, `README.md`, and optionally `bin/hypercomctl` to `<DIR>`.
- **`env-path status|add|remove [--dir DIR]`** — Inspect, register, or unregister `hypercomctl` on the user-level PATH (Windows `HKCU\Environment\Path` + `WM_SETTINGCHANGE`; Unix `~/.local/bin/hypercomctl` symlink).
- **`_install-env add|remove <DIR>`** — Quiet installer hook used by platform installers.
- **`doctor`** — Probe executable location, user PATH status, remote profiles, host connectivity, port count, active loans, and plugin tool count (exits `0` if reachable, `3` if unreachable).
