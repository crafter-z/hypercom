# HyperCom MCP Server Reference

Run via `hypercomctl mcp` (or `hypercomctl --host <NAME> mcp` / `hypercomctl --profile <NAME> mcp`).
Protocol: JSON-RPC 2.0 over stdio (`protocolVersion: "2024-11-05"`), exposing `tools`, `resources`, and `prompts`.

## Static Tools (21)

### Host & Port Discovery / Lifecycle
1. **`get_host_info`** — Return host metadata (`hostId`, `localEndpoint`, `remote` listener status, `activeLoansCount`, etc.).
2. **`list_ports`** — List all visible local ports and connected remote ports (`remote::<profile>::<port>`), with `status`, `generation`, `baudRate`, USB metadata, and active `loan`.
3. **`get_port_status`** (`portId`) — Return detailed `PortSnapshotDto` for one port.
4. **`open_port`** (`portId`, optional `baudRate`, `dataBits`, `parity`, `stopBits`, `handshake`, `dtr`, `rts`, `expectedGeneration`) — Open a serial port.
5. **`close_port`** (`portId`, optional `expectedGeneration`) — Close a serial port.
6. **`set_serial_params`** (`portId`, at least one of `baudRate`, `dataBits`, `parity`, `stopBits`, `handshake`, `dtr`, `rts`, optional `expectedGeneration`) — Update serial framing/line parameters.
7. **`set_flow_control`** (`portId`, optional `dtr`, `rts`, `pulseDtrMs`, `pulseRtsMs`, `expectedGeneration`) — Set DTR/RTS lines and/or pulse them for `1..=10000` ms (toggles relative to base line state and restores afterward). At least one of `dtr`, `rts`, `pulseDtrMs`, `pulseRtsMs` is required.

### Serial I/O & Terminal Observation
8. **`read_recent_rx`** (`portId`, optional `recent` [default 50] or `afterSeq`, `waitMs`, `limit`, `kinds`, `includeHex`, `maxChars`) — Poll port ring buffer events (`rx`, `tx`, `status`, `loan`, `note`).
   - `kinds`: optional array filter (e.g. `["rx", "note"]`); `nextSeq` still advances so cursor polling never stalls.
   - `includeHex`: when `true`, adds `dataHex` (space-separated uppercase hex) to events with `dataBase64`.
   - `maxChars`: caps `formattedText` with a truncation marker.
9. **`send_serial`** (`portId`, `text` or `hex`, optional `eol`, `source`, `expectedGeneration`) — Transmit `1..=65536` bytes.
10. **`request_serial`** (`portId`, `text` or `hex`, optional `eol`, one of `expectLine` / `expectText` / `expectHex`, optional `timeoutMs` [1..=60000, default 3000], `source`, `expectedGeneration`) — Atomically pre-register expect pattern, send, and wait for match.
11. **`add_terminal_note`** (`portId`, `text`, optional `source`) — Insert a visible `[NOTE]` line into the HyperCom terminal view.

### Exclusive Port Loans
12. **`acquire_serial_loan`** (`portId`, optional `holder`, `reason`, `ttlMs`, `autoReopen`, `expectedGeneration`) — Acquire manual exclusive lease.
13. **`heartbeat_serial_loan`** (`leaseId`, optional `extendTtlMs`) — Extend active lease TTL.
14. **`release_serial_loan`** (`leaseId`, optional `reopenOverride`) — Release lease and recover/reopen port.
15. **`list_active_leases`** — List all active serial port loans.
16. **`run_with_serial_loan`** (`portId`, `program`, optional `args`, `cwd`, `holder`, `reason`, `ttlMs`, `autoReopen`, `timeoutMs`, `expectedGeneration`) — Acquire connection-bound loan, substitute `{port}` in `args` with `portId`, inject `HYPERCOM_PORT`, `HYPERCOM_LEASE_ID`, and `HYPERCOM_TARGET` into child env, stream/capture `stdout`/`stderr`/`exitCode`, and release & reopen on exit.

### Plugins & Artifacts
17. **`list_plugin_tools`** — Discover local and connected remote plugin tool descriptors.
18. **`invoke_plugin_tool`** (`pluginId`, `tool`, optional `target`, `args`, `artifacts`, `timeoutMs`, `wait`) — Invoke any plugin tool; when `wait: true` and the tool returns a `job`, polls until completion/failure/cancellation.
19. **`poll_plugin_job`** (`jobId`, optional `target`, `afterSeq`, `waitMs`, `limit`) — Poll async plugin job state and events.
20. **`cancel_plugin_job`** (`jobId`, optional `target`) — Cancel an async plugin job.
21. **`upload_artifact`** (`filePath`, optional `target`, `name`, `ttlMs`) — Stream a local file to the target host with SHA-256 verification and return `artifactId`.

## Dynamic Plugin Tools

`tools/list` also exposes enabled local and remote plugin tools dynamically:
- Local tools: `plugin_<pluginSeg>_<tool>`
- Remote tools: `remote_<profile>_<pluginSeg>_<tool>`
- Names are sanitized and truncated to at most 64 chars (with `_2`, `_3`, ... suffixes on collision).
- When `acceptsArtifacts` is `true`, `artifacts: string[]` is added to `inputSchema`.
- When `mode == "job"`, optional `wait: boolean` and `timeoutMs: integer` are added to `inputSchema`; passing `wait: true` polls the job to terminal state automatically.

## MCP Resources (`resources/list`, `resources/read`)

| URI | MIME Type | Description |
|---|---|---|
| `hypercom://host` | `application/json` | Live host capabilities, endpoint, remote status, and active loans |
| `hypercom://ports` | `application/json` | Snapshot of all local and connected remote serial ports |
| `hypercom://leases` | `application/json` | Currently active exclusive serial port loans |
| `hypercom://plugin-tools` | `application/json` | Descriptors of all available local and remote plugin tools |

## MCP Prompts (`prompts/list`, `prompts/get`)

- **`serial-at-probe`** (`portId` required, `command` optional) — Guided AT/UART probe workflow using `get_port_status` and `request_serial`.
- **`flash-with-loan`** (`portId` required, `command` required) — Safe external flasher invocation using `run_with_serial_loan` and `{port}` substitution.
- **`diagnose-serial-log`** (`portId` required) — Inspect port state and `read_recent_rx` ring buffer events.
- **`plugin-firmware-workflow`** (`pluginId` optional) — Discover plugin tools, upload firmware with `upload_artifact`, and invoke with `wait: true`.
