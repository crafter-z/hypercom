import { expect, test } from './browserTest';
import { connectMockSerialPort, createTauriMock } from './tauriMock';

test('remote observe role receives data and a history gap without enabling writes or mixing local ports', async ({ page }) => {
  const portId = 'remote::bench::COM7';
  const generation = 3;
  await page.addInitScript({ content: createTauriMock({
    config: { language: 'zh-CN' },
    ports: [
      { id: 'COM7', name: 'COM7', port_type: 'real' },
      {
        id: portId, name: 'COM7', port_type: 'remote', host_id: 'bench', host_label: 'Bench',
        remote_port_id: 'COM7', remote_role: 'observe', remote_status: 'connected',
        remote_generation: generation, remote_baud_rate: 115200,
      },
    ],
  }) });
  await page.goto('/');
  await connectMockSerialPort(page, portId, generation);
  const terminal = page.locator(`[data-port-id="${portId}"] .terminal-content`);
  await expect(page.locator('.op-send-btn')).toBeDisabled();
  await expect(page.locator('.op-send-btn')).toHaveAttribute('title', '当前远程权限仅支持只读观察');
  await page.evaluate(({ id, generation }) => {
    const data = (port_id: string, text: string) => window.__TAURI_INTERNALS__.dispatchEvent('serial:data', {
      port_id, data: [...new TextEncoder().encode(text)], generation,
      direction: 'RX', is_hex: false, timestamp: Date.now(),
    });
    data('COM7', 'local-only\n');
    data(id, 'before gap');
    window.__TAURI_INTERNALS__.dispatchEvent('remote:serial-gap', { portId: id, generation, timestamp: Date.now() });
    data(id, 'after gap\n');
  }, { id: portId, generation });
  await expect(terminal).toHaveText(['before gap', '远程串口历史记录已超出保留范围，部分数据无法补齐。', 'after gap']);
});


test('settings can delete historical pairings on both sides through a visible confirmation', async ({ page }) => {
  await page.addInitScript({ content: createTauriMock({
    config: { language: 'zh-CN' },
    remoteClients: [{
      clientId: 'past-client', label: 'Previous client', revoked: false,
      permissions: { role: 'observe', ports: [], allowLoan: false, devicePlugins: false },
    }],
    remoteProfiles: [{
      id: 'past-host', label: 'Previous host', endpoint: '127.0.0.1:7372', serverId: 's1',
      certificateSha256: '00', clientId: 'c1', role: 'observe', ports: [],
      allowLoan: false, devicePlugins: false, status: 'error', error: 'Offline', portCount: 0,
    }],
  }) });
  await page.goto('/');
  await page.evaluate(async () => {
    const path = '/src/stores/useSystemStore.ts';
    const { useSystemStore } = await import(path);
    useSystemStore.getState().setConfigActiveTab('collaboration');
    useSystemStore.getState().toggleConfigModal(true);
  });

  const client = page.locator('.collab-list-row').filter({ hasText: 'Previous client' });
  await client.getByRole('button', { name: '撤销', exact: true }).click();
  await page.getByRole('dialog', { name: '撤销客户端权限' }).getByRole('button', { name: '确定' }).click();
  await expect(client).toContainText('已撤销');
  await client.getByRole('button', { name: '删除' }).click();
  const deleteClient = page.getByRole('dialog', { name: '删除客户端记录' });
  await expect(deleteClient).toContainText('也会撤销其访问权限');
  await deleteClient.getByRole('button', { name: '取消' }).click();
  await expect(client).toBeVisible();
  await client.getByRole('button', { name: '删除' }).click();
  await deleteClient.getByRole('button', { name: '确定' }).click();
  await expect(client).toHaveCount(0);

  const host = page.locator('.collab-list-row').filter({ hasText: 'Previous host' });
  await host.getByRole('button', { name: '删除' }).click();
  const deleteHost = page.getByRole('dialog', { name: '删除远程主机记录' });
  await expect(deleteHost).toContainText('不会撤销该主机上的授权');
  await page.keyboard.press('Escape');
  await expect(deleteHost).toHaveCount(0);
  await expect(host).toBeVisible();
  await host.getByRole('button', { name: '删除' }).click();
  await deleteHost.getByRole('button', { name: '确定' }).click();
  await expect(host).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(1);
});


test('remote writes use the host echo exactly once, not an optimistic local echo', async ({ page }) => {
  const portId = 'remote::bench::COM7';
  const generation = 3;
  await page.addInitScript({ content: createTauriMock({
    config: { language: 'zh-CN' },
    ports: [{
      id: portId, name: 'COM7', port_type: 'remote', host_id: 'bench', host_label: 'Bench',
      remote_port_id: 'COM7', remote_role: 'write', remote_status: 'connected', remote_generation: generation,
    }],
  }) });
  await page.goto('/');
  await connectMockSerialPort(page, portId, generation);
  const reported = await page.evaluate(async ({ portId, generation }) => {
    const ipc = window.__TAURI_INTERNALS__;
    const original = ipc.invoke;
    ipc.invoke = (cmd, args) => cmd === 'send_serial_data' ? Promise.resolve(2) : original(cmd, args);
    const sendModule = '/src/hooks/useSerialSend.ts';
    const trafficModule = '/src/utils/trafficStats.ts';
    const storeModule = '/src/stores/useSystemStore.ts';
    const { sendToPort } = await import(sendModule);
    const { trafficStats } = await import(trafficModule);
    const { useSystemStore } = await import(storeModule);
    const written = await sendToPort(portId, 'OK', false, 'None');
    trafficStats.flushNow();
    const beforeEcho = useSystemStore.getState().trafficStats[portId]?.txTotal ?? 0;
    ipc.dispatchEvent('serial:external-tx', { portId, generation, timestamp: Date.now(), data: [79, 75], source: 'gui' });
    trafficStats.flushNow();
    return { written, beforeEcho, afterEcho: useSystemStore.getState().trafficStats[portId]?.txTotal };
  }, { portId, generation });
  expect(reported).toEqual({ written: 2, beforeEcho: 0, afterEcho: 2 });
  await expect(page.locator(`[data-port-id="${portId}"] .terminal-content`)).toHaveText(['[gui] OK']);
});


test('collaboration settings exposes CLI PATH setup, Agent Kit export, Skill install, and interactive MCP/CLI/Tools workbench', async ({ page }) => {
  await page.addInitScript({ content: createTauriMock({
    config: { language: 'zh-CN' },
    ports: [{ id: 'COM12', name: 'COM12', port_type: 'real' }],
  }) });
  await page.goto('/');
  await page.evaluate(async () => {
    const ipc = window.__TAURI_INTERNALS__;
    const original = ipc.invoke;
    const calls: Array<{ cmd: string; args: unknown }> = [];
    (window as unknown as { __COLLAB_CALLS__?: Array<{ cmd: string; args: unknown }> }).__COLLAB_CALLS__ = calls;
    ipc.invoke = (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'plugin:dialog|save') return Promise.resolve('C:/tmp/hypercom-agent-kit-v1.0.0-e2e.zip');
      return original(cmd, args);
    };
    const path = '/src/stores/useSystemStore.ts';
    const { useSystemStore } = await import(path);
    useSystemStore.getState().setConfigActiveTab('collaboration');
    useSystemStore.getState().toggleConfigModal(true);
  });

  await expect(page.getByText('C:/Program Files/HyperCom/hypercomctl.exe')).toBeVisible();
  await page.getByRole('button', { name: '添加到用户 PATH' }).click();
  await page.getByRole('button', { name: '打包导出 CLI & MCP Skill (.zip)' }).click();
  await page.locator('.collab-skill-card').filter({ hasText: '~/.agents/skills' }).getByRole('button', { name: '安装', exact: true }).click();

  await page.getByRole('radio', { name: 'Codex', exact: true }).click();
  await expect(page.locator('.collab-pre')).toContainText('[mcp_servers.hypercom]');

  await page.getByRole('radio', { name: 'CLI 常用命令', exact: true }).click();
  await expect(page.locator('.collab-workbench-panel')).toContainText('hypercomctl loan COM12');

  await page.getByRole('radio', { name: 'MCP 工具清单', exact: true }).click();
  await expect(page.locator('.collab-workbench-panel')).toContainText('21');

  const calls = await page.evaluate(() => (window as unknown as { __COLLAB_CALLS__: Array<{ cmd: string; args: unknown }> }).__COLLAB_CALLS__);
  expect(calls.some(c => c.cmd === 'ensure_cli_in_user_path')).toBe(true);
  expect(calls.some(c => c.cmd === 'export_agent_kit')).toBe(true);
  expect(calls.some(c => c.cmd === 'install_agent_skill')).toBe(true);
});
