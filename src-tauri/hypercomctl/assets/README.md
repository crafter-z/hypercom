# HyperCom Agent & CLI Integration Kit

- **Version**: `{{VERSION}}`
- **Platform**: `{{PLATFORM}}`
- **MCP Command**: `{{MCP_COMMAND}}`

## 3-Step Quickstart

### 1. Install CLI & Agent Skill

- **Windows (PowerShell)**:
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
  ```
- **macOS / Linux**:
  ```sh
  sh ./scripts/install.sh
  ```

Or inspect/register PATH manually with `hypercomctl env-path add`.

### 2. Connect Your MCP Client

Ready-to-paste client configs are included in `mcp-configs/`:

- Generic / Claude / Cursor / Antigravity: `mcp-configs/generic.json`, `mcp-configs/claude.json`, `mcp-configs/cursor.json`, `mcp-configs/antigravity.json`
- Codex (`~/.codex/config.toml`): `mcp-configs/codex.toml`

You can also regenerate a config at any time:

```sh
hypercomctl mcp config --client cursor
hypercomctl mcp config --client codex --abs-path
```

### 3. Verify Connectivity

Start the HyperCom desktop app (or pass `--profile <NAME>` for a paired remote host) and run:

```sh
hypercomctl doctor
hypercomctl ports
```

## Export Environment Snapshot

```text
{{ENV_SNAPSHOT}}
```
