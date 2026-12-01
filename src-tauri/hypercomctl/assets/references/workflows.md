# HyperCom End-to-End Workflows

## 1. AT / UART Command Probing (Race-Free)

**CLI:**
```bash
hypercomctl --format json ports
hypercomctl --format json open COM3 --baud 115200
hypercomctl --format json request COM3 --text "AT+GMR" --eol crlf --expect-line "OK" --timeout 3s
```

**MCP:**
1. Call `list_ports` to find `portId` (e.g., `COM3`) and check `status`.
2. If `disconnected`, call `open_port({ "portId": "COM3", "baudRate": 115200 })`.
3. Call `request_serial({ "portId": "COM3", "text": "AT+GMR", "eol": "crlf", "expectLine": "OK", "timeoutMs": 3000 })`.

## 2. Firmware Flashing via Exclusive Loan (`esptool`, `openocd`, `pyocd`)

Never open the OS port directly while HyperCom owns it. Use `{port}` placeholder substitution so the exact borrowed port is passed cleanly:

**CLI:**
```bash
hypercomctl loan COM3 --reason "ESP32 firmware update" -- \
  esptool.py --port {port} --baud 921600 write_flash 0x10000 build/app.bin
```
The child process also receives `HYPERCOM_PORT=COM3`, `HYPERCOM_LEASE_ID=<id>`, and `HYPERCOM_TARGET=<endpoint>`.

**MCP:**
```json
{
  "name": "run_with_serial_loan",
  "arguments": {
    "portId": "COM3",
    "program": "esptool.py",
    "args": ["--port", "{port}", "--baud", "921600", "write_flash", "0x10000", "build/app.bin"],
    "reason": "ESP32 firmware update",
    "timeoutMs": 120000
  }
}
```
When the flasher exits, HyperCom automatically releases the lease and reopens `COM3` at its previous settings.

## 3. DTR / RTS Bootloader Reset Pulse

**CLI:**
```bash
# Pulse DTR for 150ms while keeping RTS off, then inspect boot banner:
hypercomctl flow COM3 --dtr off --rts off --pulse-dtr 150ms
hypercomctl --format ndjson tail COM3 --recent 10 --idle-timeout 3s
```

**MCP:**
1. `set_flow_control({ "portId": "COM3", "dtr": false, "rts": false, "pulseDtrMs": 150 })`
2. `read_recent_rx({ "portId": "COM3", "recent": 20, "kinds": ["rx", "status"] })`

## 4. Live RX Monitoring with Cursor Pagination

**CLI:**
```bash
hypercomctl --format ndjson tail COM3 --recent 20 --count 50 --idle-timeout 10s
```

**MCP:**
1. Initial read: `read_recent_rx({ "portId": "COM3", "recent": 20, "kinds": ["rx"], "includeHex": true, "maxChars": 4000 })` -> capture `nextSeq`.
2. Subsequent long-poll: `read_recent_rx({ "portId": "COM3", "afterSeq": 42, "waitMs": 2000, "kinds": ["rx"] })`.

## 5. Plugin Tool + Artifact Upload

**CLI:**
```bash
# 1. Upload firmware image
ART_ID=$(hypercomctl --format json artifact upload ./build/fw.bin | jq -r '.artifactId')
# 2. Invoke plugin tool and wait for job completion
hypercomctl --format json plugin call org.vendor.flasher flash \
  --args '{"portId":"COM3","verify":true}' \
  --artifact "$ART_ID" \
  --wait --timeout 120s
```

**MCP:**
1. `upload_artifact({ "filePath": "./build/fw.bin" })` -> get `artifactId`.
2. Call dynamic tool (e.g. `plugin_flasher_flash`) or `invoke_plugin_tool` with `artifacts: [artifactId]` and `wait: true`.

## 6. Remote Lab Host (`--profile` & `remote::<profile>::<port>`)

**Pairing once:**
```bash
# On host machine:
hypercomctl remote start --listen 0.0.0.0:9443
hypercomctl remote invite --label ci-agent --port COM3 --role control --allow-loan --device-plugins > invite.json

# On client/agent machine:
hypercomctl remote pair --profile lab-bench --invite-file invite.json
hypercomctl remote check --profile lab-bench
```

**Using the remote host:**
- Direct remote CLI target: `hypercomctl --profile lab-bench --format json ports`
- Or via local HyperCom host bridging connected remote ports: `remote::lab-bench::COM3`
- Dedicated MCP server for a remote host: `hypercomctl --profile lab-bench mcp`

## 7. Mutate `config.json` & Trigger/Preset Entities Safely

Never write `config.json` directly while HyperCom is running; use the host config commands so bounds are clamped, revision CAS is enforced, and GUI state updates live:

**CLI:**
```bash
# Inspect current config & revision
hypercomctl --format json config get
# Upsert a trigger rule (with empty id to auto-generate UUID)
hypercomctl --format json config set-entity triggerRules --json '{"id":"","name":"Wake AT","pattern":"READY","isRegex":false,"matchType":"contains","actionType":"respond","actionContent":"AT\\r\\n","actionIsHex":false,"isEnabled":true}'
# Focus port tab & run a saved command set
hypercomctl --format json ui focus COM3 --open
hypercomctl --format json cmdset run <SET_ID> --port COM3
```

**MCP:** `get_config` -> `upsert_config_entity` / `patch_config` -> `focus_port_tab` -> `start_command_set` / `stop_cyclic_send`.

## 8. Stream Large Files (>64 KiB) & Inspect Disk Logs

**CLI:**
```bash
# Stream a 2 MiB binary directly over COM3 in 16 KiB chunks
hypercomctl --format json send-file COM3 --file ./image.bin --chunk-size 16384 --delay 5ms --wait
# List and read persisted disk log files (and HyperCom diagnostics)
hypercomctl --format json logs list COM3
hypercomctl --format json logs read "<relPath>" --tail 65536
hypercomctl --format json diag read --limit 500
```

**MCP:** `send_serial_file` (with `filePath` locally or `artifactId` for local/remote) and `list_log_files` + `read_log_file` / `start_logging` / `stop_logging` / `read_diag_log`.
