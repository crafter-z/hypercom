// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CliMcpEnvironmentDto,
  CollaborationStatusDto,
  EnsureCliPathResultDto,
  ExportAgentKitRequest,
  ExportAgentKitResultDto,
  InstallAgentSkillRequest,
  InstallAgentSkillResultDto,
  InvitePreviewDto,
  PluginToolDescriptorDto,
  RemoteClientDto,
  RemoteInviteDto,
  RemoteProfileSummaryDto,
} from '../../../services/control';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getCollaborationStatus: vi.fn<() => Promise<CollaborationStatusDto>>(),
  remoteHostListClients: vi.fn<() => Promise<RemoteClientDto[]>>(),
  remoteClientListProfiles: vi.fn<() => Promise<RemoteProfileSummaryDto[]>>(),
  getCliMcpEnvironment: vi.fn<() => Promise<CliMcpEnvironmentDto>>(),
  ensureCliInUserPath: vi.fn<() => Promise<EnsureCliPathResultDto>>(),
  listExposedPluginTools: vi.fn<() => Promise<PluginToolDescriptorDto[]>>(),
  exportAgentKit: vi.fn<(req: ExportAgentKitRequest) => Promise<ExportAgentKitResultDto>>(),
  installAgentSkill: vi.fn<(req: InstallAgentSkillRequest) => Promise<InstallAgentSkillResultDto>>(),
  remoteHostCreateInvite: vi.fn(),
  remoteClientInspectInvite: vi.fn<(inviteJson: string) => Promise<InvitePreviewDto>>(),
  reclaimPortLoan: vi.fn(),
  remoteHostStart: vi.fn(),
  remoteHostStop: vi.fn(),
  remoteHostRevokeClient: vi.fn(),
  remoteClientPair: vi.fn(),
  remoteClientConnect: vi.fn(),
  remoteClientDisconnect: vi.fn(),
  remoteClientRemoveProfile: vi.fn(),
  onRemoteHostsChanged: vi.fn(),
  onSerialToolLoan: vi.fn(),
  notifyError: vi.fn(),
  notifySuccess: vi.fn(),
  notifyInfo: vi.fn(),
  saveDialog: vi.fn(),
  openDialog: vi.fn(),
  openHelpCenter: vi.fn(),
  writeClipboardText: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: (...args: unknown[]) => mocks.saveDialog(...args),
  open: (...args: unknown[]) => mocks.openDialog(...args),
}));

vi.mock('../../../utils/help/helpNavigation', () => ({
  openHelpCenter: (...args: unknown[]) => mocks.openHelpCenter(...args),
}));

vi.mock('../../../utils/clipboard', () => ({
  writeClipboardText: (...args: unknown[]) => mocks.writeClipboardText(...args),
}));

vi.mock('../../../services/tauri', () => ({
  controlService: {
    getCollaborationStatus: () => mocks.getCollaborationStatus(),
    remoteHostListClients: () => mocks.remoteHostListClients(),
    remoteClientListProfiles: () => mocks.remoteClientListProfiles(),
    getCliMcpEnvironment: () => mocks.getCliMcpEnvironment(),
    ensureCliInUserPath: () => mocks.ensureCliInUserPath(),
    listExposedPluginTools: () => mocks.listExposedPluginTools(),
    exportAgentKit: (req: ExportAgentKitRequest) => mocks.exportAgentKit(req),
    installAgentSkill: (req: InstallAgentSkillRequest) => mocks.installAgentSkill(req),
    remoteHostCreateInvite: (params: unknown) => mocks.remoteHostCreateInvite(params),
    remoteClientInspectInvite: (inviteJson: string) => mocks.remoteClientInspectInvite(inviteJson),
    reclaimPortLoan: (portId: string) => mocks.reclaimPortLoan(portId),
    remoteHostStart: (params: unknown) => mocks.remoteHostStart(params),
    remoteHostStop: () => mocks.remoteHostStop(),
    remoteHostRevokeClient: (clientId: string) => mocks.remoteHostRevokeClient(clientId),
    remoteClientPair: (params: unknown) => mocks.remoteClientPair(params),
    remoteClientConnect: (profileId: string) => mocks.remoteClientConnect(profileId),
    remoteClientDisconnect: (profileId: string) => mocks.remoteClientDisconnect(profileId),
    remoteClientRemoveProfile: (profileId: string) => mocks.remoteClientRemoveProfile(profileId),
  },
  eventService: {
    onRemoteHostsChanged: (...args: unknown[]) => mocks.onRemoteHostsChanged(...args),
    onSerialToolLoan: (...args: unknown[]) => mocks.onSerialToolLoan(...args),
  },
}));

vi.mock('../../../stores/useToastStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../stores/useToastStore')>();
  return {
    ...actual,
    notifyError: (...args: unknown[]) => mocks.notifyError(...args),
    notifySuccess: (...args: unknown[]) => mocks.notifySuccess(...args),
    notifyInfo: (...args: unknown[]) => mocks.notifyInfo(...args),
  };
});

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string, params?: Record<string, unknown>) => {
    if (!params) return key;
    return `${key}:${JSON.stringify(params)}`;
  } }),
}));

const { default: CollaborationSettings } = await import('./CollaborationSettings');
const { resetStoresForTests } = await import('../../../stores/resetStores');

function makeStatus(remoteEnabled = true): CollaborationStatusDto {
  return {
    hostId: 'host-1',
    protocol: 1,
    localEndpoint: '\\\\.\\pipe\\hypercom-ctl',
    localRunning: true,
    localClients: 0,
    remote: {
      enabled: remoteEnabled,
      endpoint: '127.0.0.1:7372',
      serverId: 'srv-1',
      certificateSha256: 'abc123',
    },
    remoteClients: 0,
    activeLoans: [],
  };
}

function makeCliEnv(overrides: Partial<CliMcpEnvironmentDto> = {}): CliMcpEnvironmentDto {
  return {
    appVersion: '0.2.5',
    platform: 'windows',
    arch: 'x86_64',
    cliAvailable: true,
    cliPath: 'C:\\Program Files\\HyperCom\\hypercomctl.exe',
    cliSource: 'bundled',
    cliVersion: '0.2.5',
    inUserPath: false,
    pathEntryDir: 'C:\\Program Files\\HyperCom',
    localEndpoint: 'default',
    skillTargets: [
      {
        id: 'agents',
        label: '~/.agents/skills',
        path: 'C:\\Users\\alice\\.agents\\skills\\hypercom-serial',
        detected: true,
        installed: false,
      },
      {
        id: 'codex',
        label: '~/.codex/skills',
        path: 'C:\\Users\\alice\\.codex\\skills\\hypercom-serial',
        detected: true,
        installed: true,
      },
    ],
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

async function render(): Promise<void> {
  await act(async () => {
    root.render(createElement(CollaborationSettings));
  });
  await act(async () => {
    await Promise.resolve();
  });
}

function checkboxByText(text: string): HTMLInputElement {
  const label = [...container.querySelectorAll('label')].find(el => el.textContent?.includes(text));
  expect(label).toBeDefined();
  const input = label!.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
  expect(input).not.toBeNull();
  return input!;
}

async function setCheckbox(input: HTMLInputElement, checked: boolean): Promise<void> {
  await act(async () => {
    if (input.checked !== checked) input.click();
  });
}

describe('CollaborationSettings devicePlugins integration', () => {
  beforeEach(() => {
    resetStoresForTests();
    vi.clearAllMocks();
    mocks.getCollaborationStatus.mockResolvedValue(makeStatus(true));
    mocks.remoteHostListClients.mockResolvedValue([]);
    mocks.remoteClientListProfiles.mockResolvedValue([]);
    mocks.getCliMcpEnvironment.mockResolvedValue(makeCliEnv());
    mocks.ensureCliInUserPath.mockResolvedValue({
      added: true,
      alreadyPresent: false,
      inUserPath: true,
      targetDir: 'C:\\Program Files\\HyperCom',
      message: 'Added to HKCU\\Environment\\Path',
    });
    mocks.listExposedPluginTools.mockResolvedValue([]);
    mocks.exportAgentKit.mockResolvedValue({
      outputPath: 'C:\\temp\\hypercom-agent-kit-v0.2.5.zip',
      format: 'zip',
      includedBinary: true,
      binaryName: 'hypercomctl.exe',
      fileCount: 13,
      totalBytes: 8192,
    });
    mocks.installAgentSkill.mockResolvedValue({
      installedDir: 'C:\\Users\\alice\\.agents\\skills\\hypercom-serial',
      skillFile: 'C:\\Users\\alice\\.agents\\skills\\hypercom-serial\\SKILL.md',
      fileCount: 5,
    });
    mocks.writeClipboardText.mockResolvedValue(undefined);
    mocks.openHelpCenter.mockResolvedValue(undefined);
    mocks.onRemoteHostsChanged.mockResolvedValue(() => {});
    mocks.onSerialToolLoan.mockResolvedValue(() => {});
    mocks.remoteHostCreateInvite.mockResolvedValue({
      endpoint: '127.0.0.1:7372',
      serverId: 'srv-1',
      certificateSha256: 'abc123',
      code: 'invite-1',
      ports: [],
      role: 'control',
      allowLoan: false,
      devicePlugins: true,
    } satisfies RemoteInviteDto);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('defaults devicePlugins on when switching to control without forcing it off on role changes, and passes it to createInvite', async () => {
    await render();
    const pluginCheckbox = checkboxByText('collaboration.invite.devicePlugins');
    expect(pluginCheckbox.checked).toBe(false);

    // Switching to control checks devicePlugins automatically when untouched
    const controlBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.role.control',
    )!;
    expect(controlBtn).toBeDefined();
    await act(async () => { controlBtn.click(); });
    expect(pluginCheckbox.checked).toBe(true);

    // Switching back to observe preserves the checked state
    const observeBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.role.observe',
    )!;
    await act(async () => { observeBtn.click(); });
    expect(pluginCheckbox.checked).toBe(true);

    // Generate invite passes devicePlugins: true
    const generateBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.invite.generate',
    )!;
    await act(async () => { generateBtn.click(); });
    expect(mocks.remoteHostCreateInvite).toHaveBeenCalledWith(expect.objectContaining({
      role: 'observe',
      devicePlugins: true,
    }));

    // Unchecking explicitly works and stays unchecked even if switching to control again
    await setCheckbox(pluginCheckbox, false);
    expect(pluginCheckbox.checked).toBe(false);
    await act(async () => { controlBtn.click(); });
    expect(pluginCheckbox.checked).toBe(false);
    await act(async () => { generateBtn.click(); });
    expect(mocks.remoteHostCreateInvite).toHaveBeenLastCalledWith(expect.objectContaining({
      role: 'control',
      devicePlugins: false,
    }));
  });

  it('renders plugin badges on clients & profiles and shows devicePlugins in invite preview', async () => {
    mocks.remoteHostListClients.mockResolvedValue([
      {
        clientId: 'client-1',
        label: 'Lab Client',
        revoked: false,
        permissions: { role: 'control', ports: [], allowLoan: false, devicePlugins: true },
      },
      {
        clientId: 'client-2',
        label: 'Observer Client',
        revoked: false,
        permissions: { role: 'observe', ports: [], allowLoan: false, devicePlugins: false },
      },
    ]);
    mocks.remoteClientListProfiles.mockResolvedValue([
      {
        id: 'prof-1',
        label: 'Bench A',
        endpoint: '10.0.0.2:7372',
        serverId: 'srv-a',
        certificateSha256: 'fp-a',
        clientId: 'cli-a',
        role: 'control',
        ports: [],
        allowLoan: false,
        devicePlugins: true,
        status: 'connected',
        portCount: 1,
      },
      {
        id: 'prof-2',
        label: 'Bench B',
        endpoint: '10.0.0.3:7372',
        serverId: 'srv-b',
        certificateSha256: 'fp-b',
        clientId: 'cli-b',
        role: 'observe',
        ports: [],
        allowLoan: false,
        devicePlugins: false,
        status: 'disconnected',
        portCount: 0,
      },
    ]);
    mocks.remoteClientInspectInvite.mockResolvedValue({
      endpoint: '10.0.0.5:7372',
      serverId: 'srv-5',
      certificateSha256: 'fp-5',
      expired: false,
      label: 'Preview Bench',
      ports: [],
      role: 'write',
      allowLoan: false,
      devicePlugins: true,
    });

    await render();

    // Two rows have devicePlugins=true (client-1 and prof-1) -> two plugin badges
    const pluginBadges = [...container.querySelectorAll('.port-item-badge')].filter(
      el => el.textContent?.trim() === 'collaboration.badge.plugins',
    );
    expect(pluginBadges).toHaveLength(2);

    // Inspect invite shows preview.devicePlugins
    const textarea = container.querySelector('.collab-invite-textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, '{"code":"abc"}');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const inspectBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.pair.inspect',
    )!;
    await act(async () => { inspectBtn.click(); });
    expect(container.textContent).toContain('collaboration.pair.previewPlugins');
    expect(container.textContent).toContain('collaboration.pair.previewPluginsAllowed');
  });

  it('surfaces list errors, clears consumed invite when initial connect fails, and allows cancelling connecting profiles', async () => {
    mocks.remoteHostListClients.mockRejectedValueOnce(new Error('authority read failed'));
    mocks.remoteClientListProfiles.mockResolvedValue([
      {
        id: 'prof-connecting',
        label: 'Stuck Bench',
        endpoint: '10.0.0.9:7372',
        serverId: 'srv-9',
        certificateSha256: 'fp-9',
        clientId: 'cli-9',
        role: 'observe',
        ports: ['COM1'],
        allowLoan: false,
        devicePlugins: false,
        status: 'connecting',
        portCount: 0,
      },
    ]);
    mocks.remoteClientInspectInvite.mockResolvedValue({
      endpoint: '10.0.0.5:7372',
      serverId: 'srv-5',
      certificateSha256: 'fp-5',
      expired: false,
      label: 'New Bench',
      ports: ['COM1'],
      role: 'observe',
      allowLoan: false,
      devicePlugins: false,
    });
    mocks.remoteClientPair.mockResolvedValue({
      id: 'new-bench',
      label: 'New Bench',
      endpoint: '10.0.0.5:7372',
      serverId: 'srv-5',
      certificateSha256: 'fp-5',
      clientId: 'cli-new',
      role: 'observe',
      ports: ['COM1'],
      allowLoan: false,
      devicePlugins: false,
      status: 'disconnected',
      portCount: 0,
    });
    mocks.remoteClientConnect.mockRejectedValueOnce(new Error('network unreachable'));
    mocks.remoteClientDisconnect.mockResolvedValue(undefined);

    await render();
    expect(mocks.notifyError).toHaveBeenCalledWith(expect.any(Error));

    // Connecting profile still allows clicking disconnect
    const disconnectBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.includes('sidebar.remoteHosts.disconnect'),
    ) as HTMLButtonElement | undefined;
    expect(disconnectBtn).toBeDefined();
    expect(disconnectBtn!.disabled).toBe(false);
    await act(async () => { disconnectBtn!.click(); });
    expect(mocks.remoteClientDisconnect).toHaveBeenCalledWith('prof-connecting');

    // Pair succeeds then connect fails -> invite textarea is cleared because invite was consumed
    const textarea = container.querySelector('.collab-invite-textarea') as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, '{"code":"one-shot"}');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const inspectBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.pair.inspect',
    )!;
    await act(async () => { inspectBtn.click(); });
    const pairBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.pair.confirmAndConnect',
    )!;
    await act(async () => { pairBtn.click(); });
    expect(textarea.value).toBe('');
  });

  it('renders CLI/PATH status and registers user PATH via ensureCliInUserPath', async () => {
    await render();
    expect(container.textContent).toContain('collaboration.env.source.bundled');
    expect(container.textContent).toContain('C:\\Program Files\\HyperCom\\hypercomctl.exe');
    expect(container.textContent).toContain('collaboration.env.notInPath');

    const addPathBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.env.addToPath',
    )!;
    expect(addPathBtn).toBeDefined();

    mocks.getCliMcpEnvironment.mockResolvedValueOnce(makeCliEnv({ inUserPath: true }));
    await act(async () => { addPathBtn.click(); });
    await act(async () => { await Promise.resolve(); });

    expect(mocks.ensureCliInUserPath).toHaveBeenCalledTimes(1);
    expect(mocks.notifySuccess).toHaveBeenCalledWith('collaboration.env.pathAddedToast');
    expect(container.textContent).toContain('collaboration.env.inPath');
    expect(container.textContent).toContain('Added to HKCU\\Environment\\Path');
  });

  it('exports .zip and directory agent kits via dialogs with options and target profile', async () => {
    mocks.remoteClientListProfiles.mockResolvedValue([
      {
        id: 'lab-a',
        label: 'Lab A',
        endpoint: '10.0.0.2:7372',
        serverId: 'srv-a',
        certificateSha256: 'fp-a',
        clientId: 'cli-a',
        role: 'control',
        ports: [],
        allowLoan: true,
        devicePlugins: true,
        status: 'connected',
        portCount: 1,
      },
    ]);
    mocks.saveDialog.mockResolvedValueOnce('C:\\exports\\kit.zip');
    mocks.openDialog.mockResolvedValueOnce('C:\\exports\\kit-dir');

    await render();

    const targetSelect = container.querySelector('select[aria-label="collaboration.kit.targetLabel"]') as HTMLSelectElement;
    expect(targetSelect).not.toBeNull();
    await act(async () => {
      targetSelect.value = 'lab-a';
      targetSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const exportZipBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.kit.exportZip',
    )!;
    await act(async () => { exportZipBtn.click(); });

    expect(mocks.saveDialog).toHaveBeenCalledWith(expect.objectContaining({
      defaultPath: 'hypercom-agent-kit-v0.2.5.zip',
    }));
    expect(mocks.exportAgentKit).toHaveBeenCalledWith({
      destinationPath: 'C:\\exports\\kit.zip',
      format: 'zip',
      includeBinary: true,
      includeSnapshot: true,
      mcpCommandMode: 'auto',
      profileId: 'lab-a',
    });
    expect(mocks.notifySuccess).toHaveBeenCalledWith('collaboration.kit.exportedToast');

    const includeBinaryCheck = checkboxByText('collaboration.kit.includeBinary');
    await setCheckbox(includeBinaryCheck, false);

    const exportDirBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.kit.exportDir',
    )!;
    await act(async () => { exportDirBtn.click(); });

    expect(mocks.openDialog).toHaveBeenCalledWith({ directory: true, multiple: false });
    expect(mocks.exportAgentKit).toHaveBeenLastCalledWith({
      destinationPath: 'C:\\exports\\kit-dir',
      format: 'directory',
      includeBinary: false,
      includeSnapshot: true,
      mcpCommandMode: 'auto',
      profileId: 'lab-a',
    });
  });

  it('installs skill to detected target and custom directory via installAgentSkill', async () => {
    mocks.openDialog.mockResolvedValueOnce('C:\\custom-skills');
    await render();

    const agentsCard = [...container.querySelectorAll('.collab-skill-card')].find(
      el => el.textContent?.includes('~/.agents/skills'),
    )!;
    expect(agentsCard).toBeDefined();
    expect(agentsCard.textContent).toContain('collaboration.skill.detected');
    const installBtn = [...agentsCard.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.skill.install',
    )!;
    await act(async () => { installBtn.click(); });

    expect(mocks.installAgentSkill).toHaveBeenCalledWith({
      targetDir: 'C:\\Users\\alice\\.agents\\skills\\hypercom-serial',
      includeSnapshot: true,
    });
    expect(mocks.notifySuccess).toHaveBeenCalledWith('collaboration.skill.installedToast');

    const customBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.skill.installCustom',
    )!;
    await act(async () => { customBtn.click(); });

    expect(mocks.installAgentSkill).toHaveBeenLastCalledWith({
      targetDir: 'C:\\custom-skills',
      includeSnapshot: true,
    });
  });

  it('switches MCP clients (codex TOML vs cursor JSON), toggles absPath, and copies AI setup prompt', async () => {
    await render();

    // Default client is cursor -> JSON snippet
    const preBefore = container.querySelector('.collab-workbench-panel .collab-pre')!;
    expect(preBefore.textContent).toContain('"mcpServers"');
    expect(preBefore.textContent).toContain('"command": "hypercomctl"');

    // Toggle absolute path
    const absCheck = checkboxByText('collaboration.workbench.useAbsPath');
    await setCheckbox(absCheck, true);
    expect(container.querySelector('.collab-workbench-panel .collab-pre')!.textContent).toContain(
      'C:\\\\Program Files\\\\HyperCom\\\\hypercomctl.exe',
    );

    // Switch to codex -> TOML snippet
    const codexBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.workbench.client.codex',
    )!;
    await act(async () => { codexBtn.click(); });
    const tomlPre = container.querySelector('.collab-workbench-panel .collab-pre')!.textContent ?? '';
    expect(tomlPre).toContain('[mcp_servers.hypercom]');
    expect(tomlPre).toContain('command = "C:\\\\Program Files\\\\HyperCom\\\\hypercomctl.exe"');
    expect(tomlPre).toContain('args = ["mcp"]');

    // Copy AI Auto-Setup Prompt
    const copyPromptBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.kit.copyPrompt',
    )!;
    await act(async () => { copyPromptBtn.click(); });
    expect(mocks.writeClipboardText).toHaveBeenCalledWith(
      expect.stringContaining('[mcp_servers.hypercom]'),
    );
    expect(mocks.writeClipboardText).toHaveBeenCalledWith(
      expect.stringContaining('hypercomctl doctor'),
    );
  });

  it('displays live exposed plugin tools in tools tab and opens collaboration help article', async () => {
    mocks.listExposedPluginTools.mockResolvedValue([
      {
        host: 'local',
        pluginId: 'com.acme.diag',
        pluginName: 'Acme Diag',
        installGeneration: 'gen-1',
        tool: 'probe',
        description: 'Probe device status',
        access: 'read',
        mode: 'sync',
        portScoped: true,
        acceptsArtifacts: false,
        inputSchema: { type: 'object', properties: {} },
      },
      {
        host: 'remote::lab-bench',
        pluginId: 'org.vendor.stm32-flasher',
        pluginName: 'STM32 Flasher',
        installGeneration: 'gen-2',
        tool: 'flash',
        description: 'Flash STM32 image',
        access: 'control',
        mode: 'job',
        portScoped: true,
        acceptsArtifacts: true,
        inputSchema: { type: 'object', properties: {} },
      },
    ]);

    await render();

    // Open collaboration help guide
    const guideBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.kit.openGuide',
    )!;
    await act(async () => { guideBtn.click(); });
    expect(mocks.openHelpCenter).toHaveBeenCalledWith({ articleId: 'collaboration' });

    // Switch to tools tab
    const toolsTabBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.workbench.tab.tools',
    )!;
    await act(async () => { toolsTabBtn.click(); });

    const text = container.textContent ?? '';
    expect(text).toContain('collaboration.workbench.staticToolsTitle');
    expect(text).toContain('run_with_serial_loan');
    expect(text).toContain('plugin_diag_probe');
    expect(text).toContain('remote_lab-bench_stm32-flasher_flash');
    expect(text).toContain('collaboration.workbench.acceptsArtifacts');
  });
});
