# HyperCom MCP Server Reference

Run via `hypercomctl mcp` (or `hypercomctl --host <NAME> mcp` / `hypercomctl --profile <NAME> mcp`).
Protocol: JSON-RPC 2.0 over stdio (`protocolVersion: "2024-11-05"`), exposing `tools`, `resources`, and `prompts`.

## Static Tools (50)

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
15. **`reclaim_serial_loan`** (`portId`) — Force-reclaim an active exclusive port loan on a local or connected remote port.
16. **`list_active_leases`** — List all active serial port loans.
17. **`run_with_serial_loan`** (`portId`, `program`, optional `args`, `cwd`, `holder`, `reason`, `ttlMs`, `autoReopen`, `timeoutMs`, `expectedGeneration`) — Acquire connection-bound loan, substitute `{port}` in `args` with `portId`, inject `HYPERCOM_PORT`, `HYPERCOM_LEASE_ID`, and `HYPERCOM_TARGET` into child env, stream/capture `stdout`/`stderr`/`exitCode`, and release & reopen on exit.

### Plugins, Artifacts & Streamed File Transfer
18. **`list_plugin_tools`** — Discover local and connected remote plugin tool descriptors.
19. **`invoke_plugin_tool`** (`pluginId`, `tool`, optional `target`, `args`, `artifacts`, `timeoutMs`, `wait`) — Invoke any plugin tool; when `wait: true` and the tool returns a `job`, polls until completion/failure/cancellation.
20. **`poll_plugin_job`** (`jobId`, optional `target`, `afterSeq`, `waitMs`, `limit`) — Poll async plugin job state and events.
21. **`cancel_plugin_job`** (`jobId`, optional `target`) — Cancel an async plugin job.
22. **`upload_artifact`** (`filePath`, optional `target`, `name`, `ttlMs`) — Stream a local file to the target host with SHA-256 verification and return `artifactId`.
23. **`send_serial_file`** (`portId`, `filePath` or `artifactId`, optional `chunkSize` [1..=1048576, default 4096], `delayMs` [0..=60000], `expectedGeneration`, `wait`, `timeoutMs`) — Stream a file (>64 KiB up to 100 MiB) in chunks directly over an open serial port (supporting `remote::<profile>::<port>` via `artifactId`).
24. **`poll_serial_file_send`** (`portId`, `transferId`, optional `waitMs` [0..=1000]) — Poll progress and terminal state of an active or finished streamed serial file transfer.
25. **`cancel_serial_file_send`** (`portId`, `transferId`) — Cancel an active streamed serial file transfer.

### Configuration (`config.json`), Disk Logs, Diagnostics & Workspace UI
26. **`get_config`** — Read live `configPath`, `revision`, settings, and all entities (`sendCommandSets`, `highlightRuleSets`, `protocolTemplates`, `triggerRules`, `portPresets`, `portToolConfigs`, `portGroups`, `portMeta`).
27. **`patch_config`** (`patch`, optional `expectedRevision`, `replaceAll`) — Safely merge-patch or replace `config.json` through `ConfigManager` with validation/clamping, logger sync, `pluginConfigs` protection, and live GUI sync.
28. **`upsert_config_entity`** (`kind`, `item`, optional `expectedRevision`) — Create or update one entity in `sendCommandSets`, `highlightRuleSets`, `protocolTemplates`, `triggerRules`, `portPresets`, `portToolConfigs`, `portGroups`, or `portMeta` (auto-generates UUID when `id` is empty).
29. **`delete_config_entity`** (`kind`, `id`, optional `expectedRevision`) — Delete one entity by `id` (or `portId` for `portMeta`).
30. **`list_log_files`** (optional `portId`) — List persisted serial log files in the host log directory (supports `remote::<profile>::<port>`).
31. **`read_log_file`** (`path`, optional `target`, `offset` or `tailBytes`, `maxBytes` [1..=524288]) — Read a bounded slice of a persisted serial log file.
32. **`start_logging`** (`portId`) — Start disk serial log recording for a port.
33. **`stop_logging`** (`portId`) — Flush and close active disk serial log writer for a port.
34. **`read_diag_log`** (optional `limit` [1..=20000, default 2000]) — Read trailing lines from HyperCom's own diagnostic log (`hypercom-debug.log`).
35. **`clear_diag_log`** — Clear HyperCom's diagnostic log files.
36. **`set_simulation`** (`enabled`) — Toggle development virtual simulation ports (`SIM:Loopback` / `SIM:Loopback2`; dev builds only).
37. **`get_workspace_state`** — Inspect live HyperCom GUI workspace state (active tab/port, open tabs, port metadata, active cyclic loops).
38. **`focus_port_tab`** (`portId`, optional `openIfMissing`) — Focus (and optionally open) a serial port tab in the live HyperCom GUI.
39. **`start_command_set`** (`setId`, optional `portId`) — Start a saved `SendCommandSet` (one-shot or cyclic) on a connected writable port.
40. **`stop_cyclic_send`** (optional `portId`) — Stop an active cyclic command set loop on a port.

### Remote TLS 1.3 Host & Client Management
41. **`remote_host_status`** — Get local TLS 1.3 remote listener status, `serverId`, `endpoint`, and `certificateSha256`.
42. **`remote_host_start`** (`listen`, optional `advertise`) — Start the local TLS 1.3 remote listener.
43. **`remote_host_stop`** — Stop the local TLS 1.3 remote listener.
44. **`remote_host_create_invite`** (`label`, `ports`, optional `role` [`observe`/`write`/`control`], `allowLoan`, `devicePlugins`, `ttlSecs`) — Create a one-time pairing invite JSON.
45. **`remote_host_list_clients`** — List paired remote clients registered on the local host.
46. **`remote_host_revoke_client`** (`clientId`) — Revoke a paired remote client and release its connection-bound leases.
47. **`remote_list_profiles`** — List locally stored paired remote HyperCom profiles.
48. **`remote_pair`** (`profile`, `invite`) — Redeem a one-time invite JSON and store the paired profile locally.
49. **`remote_check`** (`profile`) — Verify PIN-pinned TLS 1.3 connectivity to a saved remote profile.
50. **`remote_forget`** (`profile`) — Remove a saved remote profile locally.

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
| `hypercom://config` | `application/json` | Live validated HyperCom `config.json` snapshot (revision, settings, entities) |

## MCP Prompts (`prompts/list`, `prompts/get`)

- **`serial-at-probe`** (`portId` required, `command` optional) — Guided AT/UART probe workflow using `get_port_status` and `request_serial`.
- **`flash-with-loan`** (`portId` required, `command` required) — Safe external flasher invocation using `run_with_serial_loan` and `{port}` substitution.
- **`diagnose-serial-log`** (`portId` required) — Inspect port state and `read_recent_rx` ring buffer events.
- **`plugin-firmware-workflow`** (`pluginId` optional) — Discover plugin tools, upload firmware with `upload_artifact`, and invoke with `wait: true`.
