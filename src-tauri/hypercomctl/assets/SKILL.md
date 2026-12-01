---
name: hypercom-serial
description: Control local and remote serial ports, automate AT/UART request-response flows, pulse DTR/RTS reset lines, run exclusive port loans for flashers (esptool/openocd/pyocd), and invoke HyperCom plugin tools and artifacts via MCP or hypercomctl CLI.
---

# HyperCom Serial Control

Use this skill when interacting with hardware over UART/serial ports managed by HyperCom (local desktop instance or paired remote lab hosts via `--profile` / `remote::<profile>::<port>`).

## Choosing MCP vs `hypercomctl` CLI

- **Prefer MCP tools** (`hypercomctl mcp`) when running inside an MCP-capable AI client: structured JSON schemas, persistent host connection, MCP resources (`hypercom://ports`, `hypercom://leases`, `hypercom://plugin-tools`, `hypercom://host`), and dynamic plugin tools (`plugin_<seg>_<tool>` / `remote_<profile>_<seg>_<tool>`).
- **Use `hypercomctl` CLI** in shell/CI automation with `--format json` or `--format ndjson`:
  - Exit codes:
    - `0`: success
    - `1`: internal / I/O / output / child spawn error (`outcome_unknown`, `spawn_failed`, `artifact_io`, `profile_io`)
    - `2`: CLI usage / invalid argument error
    - `3`: host unavailable, certificate pin mismatch, or protocol mismatch
    - `4`: domain / guard error (`forbidden`, `stale_generation`, `port_busy`, `not_connected`, failed plugin job)
    - `5`: `request` expect timeout or `tail` idle timeout

## Critical Operational Rules

1. **Always inspect ports first**: call `list_ports` (MCP) or `hypercomctl --format json ports` (CLI) to verify exact `portId`, `status`, `generation`, and any active `loan`. Remote ports appear as `remote::<profile>::<port>`.
2. **Prefer atomic `request_serial` / `hypercomctl request`**: when sending a command and waiting for a reply, NEVER do `send` followed by polling RX separately—use `request_serial` / `request` so the expectation matcher is registered on the host *before* TX bytes hit the wire.
3. **NEVER open the OS serial port directly in a flasher while HyperCom holds it**:
   - External tools (`esptool.py`, `openocd`, `pyocd`, `stm32flash`, `cargo flash`, etc.) will fail with port-busy or corrupt HyperCom's RX stream if run directly.
   - Always wrap external flashers with **`run_with_serial_loan`** (MCP) or **`hypercomctl loan <PORT> -- <CMD> [ARGS...]`** (CLI). HyperCom cleanly closes the port, pauses auto-reconnect, runs the child process with `{port}` substitution and `HYPERCOM_PORT` / `HYPERCOM_LEASE_ID` env vars, heartbeats the lease, and reopens the port afterward.
4. **Upload firmware before invoking artifact-accepting plugin tools**: call `upload_artifact` (MCP) or `hypercomctl artifact upload <FILE_PATH>` (CLI) first, then pass the returned `artifactId` in `artifacts`.
5. **Respect generation CAS (`expectedGeneration` / `--generation`)**: if a port closes/reopens or is loaned, its `generation` increments. Pass the observed `generation` when strict ordering matters.
6. **Use `set_flow_control` / `hypercomctl flow` for reset pulses**: use `pulseDtrMs` / `pulseRtsMs` or `--pulse-dtr` / `--pulse-rts` (1..=10000 ms) instead of manual sleep loops when resetting boards into bootloader mode.

## Reference Guides

- [CLI Reference](references/cli-reference.md) — all `hypercomctl` subcommands, flags, remote profiles, `doctor`, `env-path`, and exit codes.
- [MCP Tools, Resources & Prompts](references/mcp-tools.md) — all 21 static MCP tools, dynamic plugin tools, resources, and prompt templates.
- [End-to-End Workflows](references/workflows.md) — AT probing, firmware flashing with `loan`, DTR/RTS reset, live RX tailing, plugin jobs, and remote hosts.
