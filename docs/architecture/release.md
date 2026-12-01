# 发版与构建

发版由 `.github/workflows/ci.yml`、`.github/workflows/publish.yml`、`.github/workflows/publish-preview.yml` 和 `.github/workflows/recover-preview.yml` 组成。客户端更新实现见 [`update.md`](update.md)。本页描述工作流契约和验收边界，不记录某次发布的操作过程。

## 质量门

`.github/workflows/ci.yml` 是分支 CI 和 stable/preview 发布流共用的 reusable workflow：

- `frontend` 使用 Node 22，执行 `npm ci`、低级别依赖审计、应用/Node 工具/e2e 三套 TypeScript 检查、`npm run test:run`、`node --test scripts/release.test.mjs` 和 `npm run build`。
- `rust` 在 Linux/Windows 矩阵执行 `cargo test --lib`、Clippy（`-D warnings`）和 release-profile 的 `cargo check --release --lib`；Linux 安装 Tauri 所需系统依赖；两平台还独立运行 `test:protocol`、`test:cli` 和 `build:cli`，并用 `--locked` 验证两份独立锁文件。
- `e2e` 安装 Chromium 并运行 Playwright。测试注入 mock Tauri IPC，不证明真实串口、原生 WebView/CSP 或安装包行为。

发布流在创建 draft 前调用同一质量门。质量门失败时不会进入可发布状态。

## 稳定版与预览版

| 项 | stable | preview |
|---|---|---|
| 工作流 | `.github/workflows/publish.yml` | `.github/workflows/publish-preview.yml` |
| tag | `vX.Y.Z`，排除 `-preview` | `vX.Y.Z-preview.N` |
| Release | 先创建 draft；清单和签名验证通过后保持 draft，由维护者 Publish | 先创建 prerelease draft；清单和签名验证通过后自动 Publish |
| Windows | NSIS 与 MSI | 仅 NSIS（WiX 不接受预发布版本号） |
| 其它平台 | Linux x86_64、macOS aarch64、macOS x86_64 | 同一平台矩阵 |

`src-tauri/tauri.conf.json`、`package.json`、`src-tauri/Cargo.toml`、两侧锁文件和 `RELEASE_NOTES.md` 的顶层版本必须与 tag 一致。`scripts/release.mjs` 的 `preflight` 负责版本、通道和首个 notes 章节校验。

## 资产、签名与清单

`tauri-apps/tauri-action@v1` 为每个矩阵项上传安装包和 updater 签名，矩阵不直接写 `latest.json`。`scripts/release.mjs` 的 `finalize`：

1. 校验 release 的 tag、通道、draft/prerelease 状态以及所有矩阵结果；
2. 检查平台安装包、版本、上传状态、签名配对和文件大小；
3. 使用 `src-tauri/tauri.conf.json` 的 updater 公钥验证 minisign `Ed`/`ED` 签名及 trusted comment；
4. 生成只引用 tag 的公开下载 URL，单次上传 `latest.json` 并回读校验版本、notes、平台键和 `pub_date`。

stable 的 `finalize` 不自动 Publish；preview 的 `finalize` 在门禁成功后 Publish。`.github/workflows/publish.yml` 的 `verify-release` 对已公开 stable 做只读复核，不替代发布前门禁。

`RELEASE_NOTES.md` 的首个版本章节同时成为 GitHub release body 和 `latest.json.notes`；后续章节保留在文件中，但不进入当前发布描述。

### CLI/MCP Sidecar 与独立产物

`hypercomctl` 同时作为桌面应用内嵌 sidecar 和独立命令行产物分发：

- **桌面内嵌 Sidecar**：`src-tauri/tauri.conf.json` 通过 `bundle.externalBin`（`binaries/hypercomctl`）将对应目标三元组的 `hypercomctl` 一并打入各平台安装包；日常开发与 CI 由 `scripts/prepare-cli-sidecar.mjs` 与 `src-tauri/build.rs`（`ensure_hypercomctl_sidecar`）准备 `src-tauri/binaries/hypercomctl-<target>`，发版矩阵则由 `scripts/release-cli.mjs` 的 `buildReleaseCli` 使用 `--locked` 构建并经 `syncCliSidecar` 同步到 `src-tauri/binaries/`。
  - **Windows**：NSIS（`src-tauri/windows/nsis-hooks.nsh`）在安装/卸载时调用 `hypercomctl.exe _install-env add/remove "$INSTDIR"`，WiX MSI（`src-tauri/windows/wix-path.wxs` 的 `HyperComUserPathEnv`）通过安装组件维护用户级 `HKCU\Environment\Path`。
  - **Linux / macOS**：Linux `.deb` 会将 sidecar 一并安装到 `/usr/bin/hypercomctl`；macOS 与 AppImage 可通过设置页或 `hypercomctl env-path add` 注册 `~/.local/bin/hypercomctl` 软链接。
- **独立签名产物**：stable 和 preview 的桌面构建矩阵还分别为 Windows x64、Linux x64、macOS Apple Silicon 和 macOS Intel 上传独立 `hypercomctl` 资产。`scripts/release-cli.mjs` 的 `buildReleaseCli` / `signReleaseCli` 使用锁定依赖并产出 `hypercomctl-<版本>-<平台>`（Windows 后缀 `.exe`）及同名 `.sig`；签名绑定文件名与发布版本，供无桌面端的远端或无头环境单独使用。发版门禁在生成桌面清单前核验四个 CLI 文件及其签名；旧标签的只读复核和 preview 恢复依据标签源码判断是否要求这些资产，不追溯要求旧版本提供 CLI。独立 CLI 资产不写入 `latest.json`，也不由桌面 updater 单独下载更新（随桌面应用整体升级而更新其内置 sidecar）。

## Preview 恢复

`.github/workflows/recover-preview.yml` 只接受同仓库、tag 未移动、原 `publish-preview.yml` 已完成且仅 finalize 失败的运行。`scripts/release.mjs` 的 recovery 校验原构建结果、重新验签并发布完整清单；已发布 release 不复用或移动 tag。

## 自动更新与平台边界

- Windows 发布 NSIS/MSI 并带 updater 签名；Linux 发布 deb/AppImage；macOS 发布 aarch64/x86_64 安装包与 app archive。
- macOS 当前未启用自动更新，`verify-release` 仍可检查其清单资产完整性。
- updater 安装前必须验证签名；公钥变更需要兼容旧客户端的过渡版本，否则旧客户端无法原地更新。
- 自动化质量门、签名清单和 Windows 原生 smoke 不等于最终安装包验收。插件 Worker/CSP、原生隔离视图、文件选择器、权限和跨平台行为需在目标平台安装包上单独确认，边界见 [`plugins.md`](plugins.md) 与 [`plugin-views.md`](plugin-views.md)。
- 协作控制面的双机、真实串口和目标平台安装包验证见[协作发布验收](collaboration-acceptance.md)。

## 相关文件

| 文件 | 作用 |
|---|---|
| `.github/workflows/ci.yml` | 日常与发版共用质量门 |
| `.github/workflows/publish.yml` | stable draft、构建、签名清单和只读验证 |
| `.github/workflows/publish-preview.yml` | preview draft、构建、签名清单和自动发布 |
| `.github/workflows/recover-preview.yml` | 未发布 preview 的 finalize 恢复 |
| `scripts/release.mjs` / `scripts/release.test.mjs` | 版本预检、发布事务、签名和清单验证 |
| `scripts/prepare-cli-sidecar.mjs` / `scripts/release-cli.mjs` | `hypercomctl` sidecar 同步与独立签名产物构建 |
| `src-tauri/windows/nsis-hooks.nsh` / `wix-path.wxs` | Windows 安装/卸载时用户级 `PATH` 注册与清理 |
| `RELEASE_NOTES.md` | 当前 release body 与 updater notes 来源 |
| `src-tauri/tauri.conf.json` | bundle 与 updater 公钥/endpoint/installMode |
| `package.json` / `src-tauri/Cargo.toml` | 前端/Rust 版本来源 |

(End of file)
