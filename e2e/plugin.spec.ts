import type { Page } from '@playwright/test';
import { test, expect } from './browserTest';
import { createConfigBackend, connectMockSerialPort } from './tauriMock';

/**
 * 插件系统 e2e（issue #17，设计 §9）。
 *
 * 复用 smoke.spec 的 mock 手法：注入 `__TAURI_INTERNALS__`，前端全链路真跑
 * （pluginHost Worker + RPC 桥 + rxPipeline + pluginObserver + viewportManager），
 * 仅 Rust 后端被 mock。覆盖设计 §9 的前端可达项：
 *  1. 启用插件 → worker 加载 → RX 注入 → 插件 terminal.append 翻译行（用例①全链路）；
 *  2. 权限拒绝路径（未授予 terminal:read/terminal:write → 无 rx 转发、旁注被拒）；
 *  3. 端口断线 → rx.detached(port-disconnected)（复审补强的断线场景；
 *     TRX→TTY 切换断流由 pluginObserver.test.ts 单测覆盖——e2e mock 无模式切换 UI）。
 * 不可达项（如实声明）：安装对话框（原生 dialog）、zip 校验（后端单测覆盖）、
 * CSP 生产构建断言（需 tauri 生产构建，本 harness 是 vite dev + mock 后端）。
 */

const PLUGIN_ID = 'com.example.hypercom-e2e';

/** demo worker：PING → PONG 旁注；断流通知写旁注。普通脚本（无 ESM）。 */
const DEMO_WORKER = `
var reloadRxCount = 0;
self.plugin.views.onOpen(() => {});
self.plugin.on('ui.buttonClick', async function (event) {
  if (event.buttonId === 'fs-run') {
    try {
      var api = self.plugin.api;
      var legacy = await api['fs.read']({ rel: 'data/legacy.bin', format: 'binary' });
      var single = await api['fs.readRange']({ rel: 'data/legacy.bin', offset: 2, length: 3 });
      var batch = await api['fs.readRanges']({ ranges: [
        { rel: 'data/legacy.bin', offset: 0, length: 2 },
        { grantId: 'e2e-directory', rel: 'a.bin', offset: 5, length: 4 },
        { rel: 'data/missing.bin', offset: 0, length: 2 }
      ] });
      var first = await api['fs.listDirectoryPage']({ grantId: 'e2e-directory', limit: 1 });
      var last = await api['fs.listDirectoryPage']({ grantId: 'e2e-directory', cursor: first.nextCursor, limit: 1 });
      await api['ui.panel.append']({ text: 'FS-RESULT:' + JSON.stringify({
        legacy: Array.from(legacy), single: Array.from(single),
        batch: batch.results.map(function (item) { return item.bytes ? Array.from(item.bytes) : item.error; }),
        pages: first.entries.concat(last.entries).map(function (item) { return item.rel; }),
        done: last.nextCursor === null, typed: single instanceof Uint8Array && batch.results[0].bytes instanceof Uint8Array
      }) + '\\n' });
    } catch (error) {
      await self.plugin.api['ui.panel.append']({ text: 'FS-ERROR:' + error.message + '\\n' });
    }
    return;
  }
  if (event.buttonId !== 'shell-run') return;
  try {
    var result = await self.plugin.api['shell.execute']({ program: 'git', args: ['--version', 'literal;echo unsafe'], timeoutMs: 120000 });
    await self.plugin.api['ui.panel.append']({ text: 'SHELL-RESULT:' + JSON.stringify(result) + '\\n' });
  } catch (error) {
    await self.plugin.api['ui.panel.append']({ text: 'SHELL-ERROR:' + error.message + '\\n' });
  }
});
self.plugin.on('rx.line', function (lines) {
  for (var i = 0; i < lines.length; i++) {
    var text = new TextDecoder().decode(lines[i].rawData);
    if (text.indexOf('PING') !== -1) {
      self.plugin.api['terminal.append']({
        portId: lines[i].portId,
        text: 'PONG<' + text.trim() + '>#' + (++reloadRxCount),
      });
    }
  }
});
self.plugin.on('rx.detached', function (e) {
  self.plugin.api['terminal.append']({
    portId: e.portId,
    text: 'RX-DETACHED:' + e.reason,
  });
});
`;

const mock = (granted: string[]) => `
(() => {
  if (window.__TAURI_INTERNALS__) return;

  const callbacks = new Map();
  let nextId = 1;
  const eventListeners = {};

  const state = { enabled: true, granted: ${JSON.stringify(granted)}, reloads: 0 };
  const PLUGIN_CONFIG = () => ({
    id: '${PLUGIN_ID}', installGeneration: 'e2e-install', enabled: state.enabled,
    grantedPermissions: [...state.granted], installedAt: 1, source: 'zip',
  });
  const configBackend = (${createConfigBackend.toString()})({ initialRevision: 1, getPluginConfigs: () => [PLUGIN_CONFIG()] });
  const PLUGIN_VIEW = () => ({
    id: '${PLUGIN_ID}',
    dir: 'C:/mock/plugins/${PLUGIN_ID}',
    enabled: state.enabled,
    grantedPermissions: [...state.granted],
    declaredPermissions: ['terminal:read', 'terminal:write', 'rx:bytes', 'ui:view', 'shell:execute', 'fs:assets', 'fs:storage', 'fs:open-dir'],
    knownPermissions: ['terminal:read', 'terminal:write', 'rx:bytes', 'ui:view', 'shell:execute', 'fs:assets', 'fs:storage', 'fs:open-dir'],
    manifest: {
      id: '${PLUGIN_ID}',
      name: 'E2E Demo',
      version: '1.0.0',
      description: 'e2e demo',
      apiVersion: '1.0',
      entry: 'main.js',
      permissions: ['terminal:read', 'terminal:write', 'rx:bytes', 'ui:view', 'shell:execute', 'fs:assets', 'fs:storage', 'fs:open-dir'],
      ui: {
        buttons: [
          { id: 'shell-run', label: 'E2E Shell Run', icon: 'Play', target: 'sidebar' },
          { id: 'fs-run', label: 'E2E File Scan', icon: 'Play', target: 'sidebar' },
        ],
        menuItems: [],
        views: [
          { id: 'tool', label: 'E2E Tool', entry: 'ui/main.js', styles: [], assets: [], modes: ['trx'], input: 'none', placements: ['workspace-tab'], portBinding: 'none', restoreOnStartup: false },
          { id: 'table', label: 'Sensor table', entry: 'ui/main.js', styles: [], assets: [], modes: ['trx'], input: 'bytes', placements: ['workspace-tab', 'serial-content'], portBinding: 'required', restoreOnStartup: false },
        ],
      },
    },
    manifestError: null,
    installedAt: 1,
    installGeneration: 'e2e-install',
  });

  window.__PLUGIN_E2E__ = state;

  window.__TAURI_INTERNALS__ = {
    invoke: async (cmd, args) => {
      if ([
        'load_command_sets',
        'load_highlight_sets',
        'load_protocol_templates',
        'load_port_tool_configs',
        'load_trigger_rules',
        'load_port_presets',
        'get_log_files',
        'list_port_leases',
        'remote_host_list_clients',
        'remote_client_list_profiles',
        'remote_list_plugin_views',
      ].includes(cmd)) {
        return [];
      }
      if ([
        'remote_host_stop',
        'remote_client_disconnect',
        'remote_client_remove_profile',
        'control_sync_plugin_tools',
        'control_plugin_reply',
        'control_plugin_job_event',
        'control_remote_view_event',
        'remote_open_plugin_view',
        'remote_close_plugin_view',
        'remote_pick_and_upload_artifact',
        'create_projected_plugin_view',
      ].includes(cmd)) {
        return null;
      }
      if (cmd === 'get_config') return configBackend.getConfig();
      if (cmd === 'get_config_path') return 'C:/mock/config.json';
      if (cmd === 'set_config') return configBackend.setConfig(args);
      if (cmd === 'update_session_snapshot') return null;
      if (cmd === 'list_plugins') return { ...configBackend.pluginSnapshot(), plugins: [PLUGIN_VIEW()] };
      if (cmd === 'reload_plugin') {
        if (!args || args.id !== '${PLUGIN_ID}' || args.expectedGeneration !== 'e2e-install') {
          throw new Error('reload identity mismatch');
        }
        state.reloads++;
        configBackend.bumpRevision();
        return configBackend.pluginSnapshot();
      }
      if (cmd === 'plugin_shell_execute') {
        state.shellRequest = structuredClone(args);
        return { exitCode: 7, stdout: 'native stdout', stderr: 'native stderr' };
      }
      if (cmd.startsWith('plugin_fs_') || cmd === 'read_plugin_asset_raw') {
        (state.fsCalls ||= []).push({ cmd, args: structuredClone(args) });
        const bytes = new Uint8Array([0, 1, 128, 255, 65, 0]);
        if (cmd === 'plugin_fs_open_session') {
          if (args.expectedGeneration !== 'e2e-install') throw new Error('file session installation mismatch');
          return '11111111-1111-4111-8111-111111111111';
        }
        if (cmd === 'plugin_fs_close_session' || cmd === 'plugin_fs_cancel' || cmd === 'plugin_fs_release') return null;
        if (cmd === 'read_plugin_asset_raw') return bytes.buffer;
        if (args.expectedGeneration !== 'e2e-install' || args.sessionId !== '11111111-1111-4111-8111-111111111111') {
          throw new Error('file request session mismatch');
        }
        if (cmd === 'plugin_fs_read_ranges') {
          let offset = 0;
          const chunks = [];
          const results = args.ranges.map(range => {
            if (range.rel === 'data/missing.bin') return { rel: range.rel, offset, length: 0, error: 'file missing' };
            const chunk = bytes.slice(range.offset, range.offset + range.length);
            const descriptor = { rel: range.rel, offset, length: chunk.length };
            offset += chunk.length;
            chunks.push(chunk);
            return descriptor;
          });
          const metadata = new TextEncoder().encode(JSON.stringify({ results }));
          const frame = new Uint8Array(8 + metadata.length + offset);
          frame.set([72, 67, 70, 82]);
          new DataView(frame.buffer).setUint32(4, metadata.length, true);
          frame.set(metadata, 8);
          let position = 8 + metadata.length;
          for (const chunk of chunks) { frame.set(chunk, position); position += chunk.length; }
          return frame.buffer;
        }
        if (cmd === 'plugin_fs_list_directory_page') {
          const last = args.cursor === 'page-2';
          return { entries: [{ name: last ? 'b.bin' : 'a.bin', rel: last ? 'b.bin' : 'a.bin', kind: 'file', size: 6, modifiedMs: 1 }], nextCursor: last ? null : 'page-2' };
        }
        throw new Error('Unhandled plugin FS command: ' + cmd);
      }
      if (cmd === 'read_plugin_asset') {
        if (args && args.relPath === 'main.js') return ${JSON.stringify(DEMO_WORKER)};
        if (args && args.relPath === 'manifest.json') return JSON.stringify(PLUGIN_VIEW().manifest);
        return null;
      }
      if (cmd === 'list_available_ports') {
        return [{ id: 'COM1', name: 'COM1', port_type: 'real', manufacturer: null, product: null }];
      }
      if (cmd === 'plugin:event|unlisten') return null;
      if (cmd === 'plugin:event|listen') {
        const id = nextId++;
        if (args && args.event) eventListeners[args.event] = args.handler;
        return id;
      }
      if (cmd === 'create_plugin_view' && state.layouts) {
        const instanceId = args.binding.viewInstanceId;
        setTimeout(() => window.__TAURI_INTERNALS__.dispatchEvent('plugin:view-message', {
          type: 'ready', instanceId, documentId: 'e2e-doc',
        }), 0);
        return null;
      }
      if (cmd === 'send_plugin_view_message' && state.layouts) return null;
      if (cmd === 'update_plugin_view' && state.layouts) {
        state.layouts.push(structuredClone(args));
        return null;
      }
      if (cmd === 'create_plugin_view') throw new Error('Native plugin view unavailable in browser e2e');
      if (cmd === 'destroy_plugin_view') return null;
      if (cmd === 'plugin:app|version') return '1.0.0-e2e';
      if (cmd === 'plugin:event|emit' || cmd === 'plugin:event|emit_to'
        || cmd === 'acknowledge_editor_close' || cmd === 'complete_editor_close' || cmd === 'cancel_editor_close'
        || cmd === 'plugin:window|set_title' || cmd === 'prevent_screen_off' || cmd === 'prevent_sleep'
        || cmd === 'plugin:webview|set_webview_zoom' || cmd === 'append_diag_log') return null;
      if (cmd === 'plugin:window|is_maximized' || cmd === 'plugin:window|is_always_on_top') return false;
      if (cmd === 'get_session_snapshot') return null;
      if (cmd === 'get_system_status')
        return { status: 'normal', memoryUsedMb: 0, cpuUsage: 0 };
      (window.__E2E_UNKNOWN_COMMANDS__ ||= []).push(cmd);
      throw new Error('Unhandled mocked Tauri command: ' + cmd);
    },
    dispatchEvent: (event, payload) => {
      const handlerId = eventListeners[event];
      const cb = callbacks.get(handlerId);
      if (cb) cb({ event, id: handlerId, payload });
    },
    transformCallback: (cb, once = false) => {
      const id = nextId++;
      callbacks.set(id, (data) => {
        if (once) callbacks.delete(id);
        return cb && cb(data);
      });
      return id;
    },
    unregisterCallback: (id) => { callbacks.delete(id); },
    metadata: {
      currentWindow: { label: 'main' },
      currentWebview: { windowLabel: 'main', label: 'main' },
    },
    convertFileSrc: (filePath, protocol = 'asset') =>
      'http://' + protocol + '.localhost/' + encodeURIComponent(filePath),
  };

  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: () => {},
  };
})();
`;

/** Open COM1's display, then explicitly establish its mocked receive session. */
async function openCom1Tab(page: Page): Promise<void> {
  await page.locator('.port-item-name', { hasText: 'COM1' }).dblclick();
  await expect(page.locator('.tab-item', { hasText: 'COM1' })).toBeVisible();
  await connectMockSerialPort(page, 'COM1');
}

/** 通过 mock 事件桥向应用派发一条 serial:data。 */
async function dispatchSerialData(page: Page, portId: string, text: string): Promise<void> {
  await page.evaluate(
    ({ portId, text }) => {
      const bytes = Array.from(new TextEncoder().encode(text));
      window.__TAURI_INTERNALS__.dispatchEvent('serial:data', {
        port_id: portId,
        timestamp: Date.now(),
        direction: 'RX',
        data: bytes,
        is_hex: false,
      });
    },
    { portId, text },
  );
}

test.describe('插件系统（issue #17）', () => {
  /** 打开应用（授予集随 mock 一起在 goto 前注入，消除 boot 竞态）。 */
  async function openApp(page: Page, granted: string[]): Promise<void> {
    await page.addInitScript(mock(granted));
    await page.goto('/');
    await expect(page.locator('.app-root')).toBeVisible();
  }

  test.afterEach(async ({ page }) => {
    const unknown = await page.evaluate(() => window.__E2E_UNKNOWN_COMMANDS__ ?? []);
    expect(unknown, 'mocked unknown Tauri commands').toEqual([]);
  });

  test('启用插件 → RX 注入 → 插件写 PONG 旁注（worker + RPC + 观察器全链路）', async ({ page }) => {
    await openApp(page, ['terminal:read', 'terminal:write']);
    await openCom1Tab(page);
    // 插件宿主 boot（refresh → 写回 store → 订阅 → syncWithConfig 拉 worker）。
    await dispatchSerialData(page, 'COM1', 'PING alpha\n');
    await expect(page.locator('.terminal-line .terminal-content').filter({ hasText: 'PONG<PING alpha>' })).toBeVisible();
  });

  test('插件按钮通过真实 Worker 执行命令并展示退出码和两个输出流', async ({ page }) => {
    await openApp(page, ['shell:execute']);
    await page.getByRole('button', { name: 'E2E Demo: E2E Shell Run', exact: true }).click();
    await expect(page.locator('.plugin-panel-content')).toContainText('SHELL-RESULT:{"exitCode":7,"stdout":"native stdout","stderr":"native stderr"}');
    // The mock sees one program plus literal args, not a concatenated shell expression.
    expect(await page.evaluate(() => (window.__PLUGIN_E2E__ as unknown as { shellRequest: unknown }).shellRequest)).toEqual({
      pluginId: PLUGIN_ID, expectedGeneration: 'e2e-install',
      request: { program: 'git', args: ['--version', 'literal;echo unsafe'], timeoutMs: 120000 },
    });
  });

  test('真实 Worker 保持旧整读并接收窗口批量原始字节和分页结果', async ({ page }) => {
    await openApp(page, ['fs:assets', 'fs:storage', 'fs:open-dir']);
    await page.getByRole('button', { name: 'E2E Demo: E2E File Scan', exact: true }).click();
    await expect(page.locator('.plugin-panel-content')).toContainText('FS-RESULT:{"legacy":[0,1,128,255,65,0],"single":[128,255,65],"batch":[[0,1],[0],"file missing"],"pages":["a.bin","b.bin"],"done":true,"typed":true}');
    const readCalls = () => page.evaluate(() => (window.__PLUGIN_E2E__ as unknown as {
      fsCalls: Array<{ cmd: string; args: Record<string, unknown> }>;
    }).fsCalls);
    await expect.poll(async () => (await readCalls()).filter(call => call.cmd === 'plugin_fs_release').length).toBe(4);
    const calls = await readCalls();
    expect(calls.filter(call => call.cmd === 'plugin_fs_open_session')).toHaveLength(1);
    expect(calls.filter(call => call.cmd === 'plugin_fs_read_ranges')).toHaveLength(2);
    const range = calls.find(call => call.cmd === 'plugin_fs_read_ranges')!;
    expect(range.args.ranges).toEqual([{ rel: 'data/legacy.bin', offset: 2, length: 3 }]);
    expect(range.args.priority).toBe('background');
    expect(typeof range.args.requestId).toBe('string');
  });

  test('插件设置真实重载按钮刷新 generation/revision 后仍可响应 RX', async ({ page }) => {
    await openApp(page, ['terminal:read', 'terminal:write']);
    await openCom1Tab(page);
    await dispatchSerialData(page, 'COM1', 'PING before-reload\n');
    await expect(page.locator('.terminal-line .terminal-content').filter({ hasText: 'PONG<PING before-reload>#1' })).toBeVisible();

    await page.locator('.titlebar-right button[aria-label="设置"]').click();
    await page.locator('.modal-nav-item').filter({ hasText: '插件' }).click();
    const reload = page.getByRole('button', { name: '重载已安装代码', exact: true });
    await expect(reload).toBeEnabled();
    await reload.click();
    await expect.poll(() => page.evaluate(() => window.__PLUGIN_E2E__.reloads)).toBe(1);
    await expect(reload).toBeEnabled();

    await dispatchSerialData(page, 'COM1', 'PING after-reload\n');
    await expect(page.locator('.terminal-line .terminal-content').filter({ hasText: 'PONG<PING after-reload>#1' })).toBeVisible();
    await expect(page.locator('.terminal-line .terminal-content').filter({ hasText: 'PONG<' })).toHaveCount(2);
  });

  test('权限拒绝路径：未授予 terminal:read/write → 无 rx 转发、旁注被拒', async ({ page }) => {
    // 未授予任何权限：rxEligiblePluginIds 不含该插件（rx.line 不转发），
    // terminal.append 也会被调用时权限校验拒绝——PONG 永不出现。
    await openApp(page, []);
    await openCom1Tab(page);
    await dispatchSerialData(page, 'COM1', 'PING denied\n');
    await expect(page.locator('.terminal-line .terminal-content').first()).toContainText('PING denied');
    await expect(page.locator('.terminal-line .terminal-content').filter({ hasText: 'PONG<PING denied>' })).toHaveCount(0);
  });

  test('端口断线 → rx.detached(port-disconnected) → 插件写断流旁注', async ({ page }) => {
    await openApp(page, ['terminal:read', 'terminal:write']);
    await openCom1Tab(page);
    await dispatchSerialData(page, 'COM1', 'PING before-disconnect\n');
    await expect(page.locator('.terminal-line .terminal-content').filter({ hasText: 'PONG<PING before-disconnect>' })).toBeVisible();
    // 让宿主派发断线状态（useSerialReceive → notifyPortDisconnected → rx.detached）。
    await page.evaluate(() => {
      window.__TAURI_INTERNALS__.dispatchEvent('serial:status', { port_id: 'COM1', status: 'disconnected' });
    });
    await expect(page.locator('.terminal-line .terminal-content').filter({ hasText: 'RX-DETACHED:port-disconnected' })).toBeVisible();
  });
  test('插件工具入口位于标签栏并使用宿主浮层', async ({ page }) => {
    await openApp(page, ['ui:view']);
    const launcher = page.locator('.tab-bar-actions .plugin-view-picker-trigger');
    await expect(launcher).toBeVisible();
    await expect(page.locator('.tab-bar-actions select')).toHaveCount(0);
    await launcher.click();
    await expect(page.getByRole('listbox', { name: '打开插件工具页…' })).toBeVisible();
    await expect(page.locator('.plugin-view-picker-option-label').filter({ hasText: 'E2E Tool' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox', { name: '打开插件工具页…' })).toHaveCount(0);
  });

  test('设置保持打开、展开和关闭时插件不被整体隐藏', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openApp(page, ['ui:view']);
    await page.evaluate(() => Object.assign(window.__PLUGIN_E2E__!, { layouts: [] }));
    await page.locator('.tab-bar-actions .plugin-view-picker-trigger').click();
    await page.locator('.plugin-view-picker-option-label').filter({ hasText: 'E2E Tool' }).click();
    const layouts = () => page.evaluate(() => (window.__PLUGIN_E2E__ as unknown as {
      layouts: { instanceId: string; visible: boolean; rect: { inputBlocked?: boolean }; occlusions: unknown[] }[];
    }).layouts);
    await expect.poll(async () => (await layouts()).at(-1)?.visible).toBe(true);
    const before = await layouts();
    const instanceId = before.at(-1)!.instanceId;
    await page.locator('.titlebar-right button[aria-label="设置"]').click();
    const dialog = page.locator('.modal-dialog');
    await expect(dialog).toBeVisible();
    const checkDialog = async () => {
      expect((await layouts()).slice(before.length).every(layout => layout.visible)).toBe(true);
      await expect.poll(async () => (await layouts()).at(-1)).toMatchObject({
        instanceId, visible: true, rect: { inputBlocked: true }, occlusions: [await dialog.boundingBox()],
      });
    };
    await checkDialog();
    await dialog.getByRole('button', { name: '扩大编辑空间' }).click();
    await expect(dialog).toHaveClass(/modal-dialog-expanded/);
    await checkDialog();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect.poll(async () => (await layouts()).at(-1)).toMatchObject({ instanceId, visible: true, occlusions: [] });
    expect((await layouts()).at(-1)?.rect.inputBlocked).not.toBe(true);
  });

  test('终端插件选择器按内容占宽，与联动按钮没有预留空白', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openApp(page, ['ui:view', 'rx:bytes']);
    await openCom1Tab(page);
    await page.evaluate(async () => {
      const { useAppStore } = await import('/src/stores/useAppStore.ts');
      useAppStore.getState().openTab('COM2');
      useAppStore.getState().splitPane('vertical');
    });
    const bar = page.locator('.terminal-filter-bar:visible').filter({ has: page.locator('.plugin-view-picker') }).first();
    const trigger = bar.locator('.plugin-view-picker-trigger');
    await expect(trigger).toBeVisible();
    for (const language of ['zh-CN', 'en-US']) {
      await page.evaluate(async language => {
        const { default: i18n } = await import('/src/i18n.ts'); await i18n.changeLanguage(language);
      }, language);
      for (const width of [1440, 980, 620]) {
        await page.setViewportSize({ width, height: 900 });
        await expect.poll(() => bar.evaluate(element => {
          const wrapper = element.querySelector('.plugin-view-picker')!.getBoundingClientRect();
          const button = element.querySelector('.plugin-view-picker-trigger')!.getBoundingClientRect();
          const link = element.querySelector('.timeline-entry')!.getBoundingClientRect();
          const gap = parseFloat(getComputedStyle(element.querySelector('.terminal-filter-main') ?? element).columnGap);
          return Math.abs(wrapper.width - button.width) < 1 && Math.abs(link.left - button.right - gap) < 1
            && Math.abs(link.top - button.top) <= 2 && button.width <= 120;
        })).toBe(true);
      }
    }
    await page.evaluate(async () => { const { default: i18n } = await import('/src/i18n.ts'); await i18n.changeLanguage('zh-CN'); });
    await trigger.click();
    await expect(page.getByRole('option', { name: /Sensor table/ })).toBeVisible();
    await expect(page.getByRole('option', { name: /^终端/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await page.setViewportSize({ width: 1140, height: 900 });
    await bar.screenshot({ path: '.npm-cache/trx-picker-spacing.png', animations: 'disabled' });
  });

  test('普通 COM 标签绑定 Sensor table 在浏览器 native 边界明确降级不可用', async ({ page }) => {
    await openApp(page, ['ui:view', 'rx:bytes']);
    await openCom1Tab(page);
    await page.locator('.tab-bar-actions .plugin-view-picker-trigger').click();
    const table = page.getByRole('option', { name: 'Sensor table' });
    await expect(table).toBeVisible();
    await table.click();
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await expect(page.locator('.tab-item.active')).toContainText('Sensor table');
    await expect(page.locator('.plugin-view-tab:visible .plugin-view-source-port')).toHaveText('· COM1');
    await expect(page.locator('.plugin-view-placeholder strong')).toHaveText('插件视图不可用');
    // A plain create failure is classified as a transient runtime error: the
    // surface explains it in the active language and keeps a retry, instead of
    // the previous generic English message.
    await expect(page.locator('.plugin-view-placeholder')).toContainText('插件页面运行出错');
    await expect(page.locator('.plugin-view-placeholder .plugin-view-failure-actions')).toContainText('重试');
    await expect(page.locator('.tab-item').filter({ hasText: 'COM1' })).toBeVisible();
    // Closing the unavailable tab exercises the explicit idempotent destroy boundary.
    await page.locator('.tab-item').filter({ hasText: 'Sensor table' }).locator('.tab-close').click();
    await expect(page.locator('.tab-item').filter({ hasText: 'Sensor table' })).toHaveCount(0);
  });
});
