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
  PluginToolDescriptorDto,
  RemoteProfileSummaryDto,
} from '../../../services/control';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getCollaborationStatus: vi.fn<() => Promise<CollaborationStatusDto>>(),
  remoteClientListProfiles: vi.fn<() => Promise<RemoteProfileSummaryDto[]>>(),
  getCliMcpEnvironment: vi.fn<() => Promise<CliMcpEnvironmentDto>>(),
  ensureCliInUserPath: vi.fn<() => Promise<EnsureCliPathResultDto>>(),
  listExposedPluginTools: vi.fn<() => Promise<PluginToolDescriptorDto[]>>(),
  exportAgentKit: vi.fn<(req: ExportAgentKitRequest) => Promise<ExportAgentKitResultDto>>(),
  installAgentSkill: vi.fn<(req: InstallAgentSkillRequest) => Promise<InstallAgentSkillResultDto>>(),
  reclaimPortLoan: vi.fn(),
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
    remoteClientListProfiles: () => mocks.remoteClientListProfiles(),
    getCliMcpEnvironment: () => mocks.getCliMcpEnvironment(),
    ensureCliInUserPath: () => mocks.ensureCliInUserPath(),
    listExposedPluginTools: () => mocks.listExposedPluginTools(),
    exportAgentKit: (req: ExportAgentKitRequest) => mocks.exportAgentKit(req),
    installAgentSkill: (req: InstallAgentSkillRequest) => mocks.installAgentSkill(req),
    reclaimPortLoan: (portId: string) => mocks.reclaimPortLoan(portId),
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

describe('CollaborationSettings (AI Collaboration)', () => {
  beforeEach(() => {
    resetStoresForTests();
    vi.clearAllMocks();
    mocks.getCollaborationStatus.mockResolvedValue(makeStatus(true));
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
    mocks.reclaimPortLoan.mockResolvedValue({ state: 'reopened' });
    mocks.writeClipboardText.mockResolvedValue(undefined);
    mocks.openHelpCenter.mockResolvedValue(undefined);
    mocks.onRemoteHostsChanged.mockResolvedValue(() => {});
    mocks.onSerialToolLoan.mockResolvedValue(() => {});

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

  it('exports .zip and directory agent kits via dialogs with options and shared target profile', async () => {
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

    const preBefore = container.querySelector('.collab-workbench-panel .collab-pre')!;
    expect(preBefore.textContent).toContain('"mcpServers"');
    expect(preBefore.textContent).toContain('"command": "hypercomctl"');

    const absCheck = checkboxByText('collaboration.workbench.useAbsPath');
    await setCheckbox(absCheck, true);
    expect(container.querySelector('.collab-workbench-panel .collab-pre')!.textContent).toContain(
      'C:\\\\Program Files\\\\HyperCom\\\\hypercomctl.exe',
    );

    const codexBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.workbench.client.codex',
    )!;
    await act(async () => { codexBtn.click(); });
    const tomlPre = container.querySelector('.collab-workbench-panel .collab-pre')!.textContent ?? '';
    expect(tomlPre).toContain('[mcp_servers.hypercom]');
    expect(tomlPre).toContain('command = "C:\\\\Program Files\\\\HyperCom\\\\hypercomctl.exe"');
    expect(tomlPre).toContain('args = ["mcp"]');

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

  it('displays live exposed plugin tools, reclaims active port leases, and opens help article', async () => {
    mocks.getCollaborationStatus.mockResolvedValue({
      ...makeStatus(true),
      activeLoans: [{
        leaseId: 'lease-1',
        portId: 'COM5',
        generation: 1,
        holder: 'mcp:cursor',
        reason: 'firmware flash',
        acquiredAtMs: Date.now(),
        autoReopen: true,
        connectionBound: false,
      }],
    });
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

    // Active port lease row & reclaim
    expect(container.textContent).toContain('COM5');
    expect(container.textContent).toContain('mcp:cursor');
    const reclaimBtn = [...container.querySelectorAll('button')].find(
      btn => btn.textContent?.trim() === 'collaboration.leases.reclaim',
    )!;
    await act(async () => { reclaimBtn.click(); });
    expect(mocks.reclaimPortLoan).toHaveBeenCalledWith('COM5');
    expect(mocks.notifySuccess).toHaveBeenCalledWith('collaboration.loan.reclaimed');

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
