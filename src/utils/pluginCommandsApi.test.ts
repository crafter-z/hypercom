import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginManifestView, SendCommand, SendCommandSet } from '../types';

const mockConfig = {
  getConfig: vi.fn(),
  setConfig: vi.fn(),
};

vi.mock('../services/tauri', () => ({
  configService: mockConfig,
}));

const mockExecuteQuickCommand = vi.fn();
vi.mock('./commandExecution', () => ({
  executeQuickCommand: (...args: unknown[]) => mockExecuteQuickCommand(...args),
}));

const { useAppStore } = await import('../stores/useAppStore');
const { useRuleStore } = await import('../stores/useRuleStore');
const { resetStoresForTests } = await import('../stores/resetStores');
const { getEntityEditorSnapshot, updateEntityDraft } = await import('./entityEditor');
const {
  PLUGIN_COMMAND_WORKSPACE_OPS,
  isPluginCommandWorkspaceOp,
  executePluginCommandWorkspaceApi,
} = await import('./pluginCommandsApi');

const PLUGIN_ID = 'com.example.commands';

function makeManifest(portWhitelist?: string[]): PluginManifestView {
  return {
    id: PLUGIN_ID,
    name: 'Commands Plugin',
    version: '1.0.0',
    description: '',
    apiVersion: '1',
    permissions: ['commands:read', 'commands:write', 'workspace:read', 'serial:send', 'serial:control'],
    ...(portWhitelist !== undefined ? { serial: { portWhitelist } } : {}),
  };
}

function makeSet(overrides: Partial<SendCommandSet> = {}): SendCommandSet {
  return {
    id: 'set-1',
    name: 'Default Set',
    isLoop: false,
    loopDelay: 100,
    repeatCount: 0,
    commands: [
      {
        id: 'cmd-2',
        name: 'Second',
        order: 2,
        delay: 50,
        type: 'string',
        content: 'AT+VER',
        appendLineEnding: '\\r\\n',
      },
      {
        id: 'cmd-1',
        name: 'First',
        order: 0,
        delay: 10,
        type: 'hex',
        content: 'AA BB',
        appendLineEnding: 'None',
      },
    ],
    ...overrides,
  };
}

describe('pluginCommandsApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStoresForTests();
    mockExecuteQuickCommand.mockResolvedValue(true);
    mockConfig.getConfig.mockImplementation(async () => ({
      ...useAppStore.getState().config,
      revision: useAppStore.getState().config.revision ?? 1,
    }));
    mockConfig.setConfig.mockResolvedValue(true);
  });

  it('exposes the exact command & workspace operation guard', () => {
    for (const op of PLUGIN_COMMAND_WORKSPACE_OPS) {
      expect(isPluginCommandWorkspaceOp(op)).toBe(true);
    }
    expect(isPluginCommandWorkspaceOp('commands.unknown')).toBe(false);
    expect(isPluginCommandWorkspaceOp('serial.send')).toBe(false);
  });

  describe('commands.listSets & commands.getActiveSet', () => {
    it('returns deep-cloned ordered command sets', async () => {
      const source = makeSet();
      useRuleStore.getState().setSendCommandSets([source]);

      const result = (await executePluginCommandWorkspaceApi('commands.listSets', null, {
        pluginId: PLUGIN_ID,
        manifest: makeManifest(),
        grantedPermissions: ['commands:read'],
      })) as SendCommandSet[];

      expect(result).toHaveLength(1);
      expect(result[0].commands.map((c) => c.id)).toEqual(['cmd-1', 'cmd-2']);

      // Mutating the returned copy must not mutate store state.
      result[0].name = 'Mutated';
      result[0].commands[0].content = 'FF';
      expect(useRuleStore.getState().sendCommandSets[0].name).toBe('Default Set');
      expect(useRuleStore.getState().sendCommandSets[0].commands.find((c) => c.id === 'cmd-1')?.content).toBe('AA BB');
    });

    it('returns active set id and cloned active set, or nulls when unset', async () => {
      const empty = await executePluginCommandWorkspaceApi('commands.getActiveSet', null, {
        pluginId: PLUGIN_ID,
        manifest: makeManifest(),
        grantedPermissions: ['commands:read'],
      });
      expect(empty).toEqual({ activeSetId: null, set: null });

      useRuleStore.getState().setSendCommandSets([makeSet({ id: 's-a' }), makeSet({ id: 's-b', name: 'B' })]);
      useRuleStore.getState().setActiveSendCommandSetId('s-b');

      const active = (await executePluginCommandWorkspaceApi('commands.getActiveSet', null, {
        pluginId: PLUGIN_ID,
        manifest: makeManifest(),
        grantedPermissions: ['commands:read'],
      })) as { activeSetId: string | null; set: SendCommandSet | null };

      expect(active.activeSetId).toBe('s-b');
      expect(active.set?.name).toBe('B');
      expect(active.set?.commands.map((c) => c.id)).toEqual(['cmd-1', 'cmd-2']);
    });

    it('rejects read ops when commands:read is missing', async () => {
      await expect(
        executePluginCommandWorkspaceApi('commands.listSets', null, {
          pluginId: PLUGIN_ID,
          manifest: makeManifest(),
          grantedPermissions: [],
        }),
      ).rejects.toThrow(/commands:read/);
    });
  });

  describe('commands.sendSaved', () => {
    beforeEach(() => {
      const baudCmd: SendCommand = {
        kind: 'setParams',
        baudRate: 115200,
        id: 'cmd-baud',
        name: 'Switch 115200',
        order: 3,
        delay: 0,
        type: 'string',
        content: '',
        appendLineEnding: 'None',
      };
      const unknownCmd = {
        kind: 'futureStep',
        id: 'cmd-unknown',
        name: 'Future',
        order: 4,
        delay: 0,
        type: 'string',
        content: '',
        appendLineEnding: 'None',
      } as unknown as SendCommand;

      const set = makeSet();
      set.commands.push(baudCmd, unknownCmd);
      useRuleStore.getState().setSendCommandSets([set]);

      useAppStore.setState({
        ports: [
          { id: 'COM3', name: 'COM3', status: 'connected', type: 'real', isHidden: false, mode: 'trx' },
          { id: 'COM9', name: 'COM9', status: 'connected', type: 'real', isHidden: false, mode: 'trx' },
        ],
        tabs: [
          { id: 'tab-1', kind: 'serial', portId: 'COM3', title: 'COM3', isPinned: false, splitPaneId: 'main' },
        ],
        activeTabId: 'tab-1',
      });
    });

    it('executes a saved send command on the active port', async () => {
      const result = await executePluginCommandWorkspaceApi(
        'commands.sendSaved',
        { setId: 'set-1', commandId: 'cmd-1' },
        {
          pluginId: PLUGIN_ID,
          manifest: makeManifest(['COM3']),
          grantedPermissions: ['commands:write', 'serial:send'],
        },
      );

      expect(result).toEqual({ executed: true, portId: 'COM3', setId: 'set-1', commandId: 'cmd-1' });
      expect(mockExecuteQuickCommand).toHaveBeenCalledTimes(1);
      expect(mockExecuteQuickCommand).toHaveBeenCalledWith('COM3', expect.objectContaining({ id: 'cmd-1' }));
    });

    it('executes a saved setParams command when serial:control is granted', async () => {
      const result = await executePluginCommandWorkspaceApi(
        'commands.sendSaved',
        { setId: 'set-1', commandId: 'cmd-baud', portId: 'COM3' },
        {
          pluginId: PLUGIN_ID,
          manifest: makeManifest(['COM3']),
          grantedPermissions: ['commands:write', 'serial:control'],
        },
      );

      expect(result).toEqual({ executed: true, portId: 'COM3', setId: 'set-1', commandId: 'cmd-baud' });
      expect(mockExecuteQuickCommand).toHaveBeenCalledWith('COM3', expect.objectContaining({ id: 'cmd-baud', baudRate: 115200 }));
    });

    it('rejects send step when serial:send is missing', async () => {
      await expect(
        executePluginCommandWorkspaceApi(
          'commands.sendSaved',
          { setId: 'set-1', commandId: 'cmd-1' },
          {
            pluginId: PLUGIN_ID,
            manifest: makeManifest(['COM3']),
            grantedPermissions: ['commands:write', 'serial:control'],
          },
        ),
      ).rejects.toThrow(/serial:send/);
      expect(mockExecuteQuickCommand).not.toHaveBeenCalled();
    });

    it('rejects setParams step when serial:control is missing', async () => {
      await expect(
        executePluginCommandWorkspaceApi(
          'commands.sendSaved',
          { setId: 'set-1', commandId: 'cmd-baud' },
          {
            pluginId: PLUGIN_ID,
            manifest: makeManifest(['COM3']),
            grantedPermissions: ['commands:write', 'serial:send'],
          },
        ),
      ).rejects.toThrow(/serial:control/);
      expect(mockExecuteQuickCommand).not.toHaveBeenCalled();
    });

    it('rejects a port outside manifest serial.portWhitelist', async () => {
      await expect(
        executePluginCommandWorkspaceApi(
          'commands.sendSaved',
          { setId: 'set-1', commandId: 'cmd-1', portId: 'COM9' },
          {
            pluginId: PLUGIN_ID,
            manifest: makeManifest(['COM3']),
            grantedPermissions: ['commands:write', 'serial:send'],
          },
        ),
      ).rejects.toThrow(/portWhitelist/);
      expect(mockExecuteQuickCommand).not.toHaveBeenCalled();
    });

    it('rejects when there is no active port and no explicit portId', async () => {
      useAppStore.setState({ activeTabId: null });

      await expect(
        executePluginCommandWorkspaceApi(
          'commands.sendSaved',
          { setId: 'set-1', commandId: 'cmd-1' },
          {
            pluginId: PLUGIN_ID,
            manifest: makeManifest(['COM3']),
            grantedPermissions: ['commands:write', 'serial:send'],
          },
        ),
      ).rejects.toThrow('无可用目标串口');
      expect(mockExecuteQuickCommand).not.toHaveBeenCalled();
    });

    it('rejects non-executable unknown command steps', async () => {
      await expect(
        executePluginCommandWorkspaceApi(
          'commands.sendSaved',
          { setId: 'set-1', commandId: 'cmd-unknown' },
          {
            pluginId: PLUGIN_ID,
            manifest: makeManifest(['COM3']),
            grantedPermissions: ['commands:write', 'serial:send', 'serial:control'],
          },
        ),
      ).rejects.toThrow(/不支持执行/);
      expect(mockExecuteQuickCommand).not.toHaveBeenCalled();
    });
  });

  describe('commands.saveSets', () => {
    it('validates, renumbers densely, and persists via entityEditor', async () => {
      useAppStore.getState().setConfig({ revision: 5, sendCommandSets: [] });

      const payload = {
        sets: [
          {
            id: 'set-new',
            name: 'Init Sequence',
            isLoop: false,
            loopDelay: 250,
            repeatCount: 1,
            commands: [
              {
                id: 'c-1',
                name: 'Baud',
                order: 10,
                delay: 50,
                type: 'string',
                content: '',
                appendLineEnding: 'None',
                kind: 'setParams',
                baudRate: 115200,
              },
              {
                id: 'c-2',
                name: 'Ping',
                order: 99,
                delay: 100,
                type: 'string',
                content: 'AT',
                appendLineEnding: '\\r\\n',
              },
            ],
          },
        ],
      };

      const res = await executePluginCommandWorkspaceApi('commands.saveSets', payload, {
        pluginId: PLUGIN_ID,
        manifest: makeManifest(),
        grantedPermissions: ['commands:write'],
      });

      expect(res).toEqual({ saved: true, count: 1 });
      expect(mockConfig.setConfig).toHaveBeenCalledTimes(1);
      const savedSets = useRuleStore.getState().sendCommandSets;
      expect(savedSets).toHaveLength(1);
      expect(savedSets[0].schemaVersion).toBe(2);
      expect(savedSets[0].commands.map((c) => c.order)).toEqual([0, 1]);
      expect(getEntityEditorSnapshot('sendCommandSets').dirty).toBe(false);
    });

    it('rejects invalid shapes without touching entityEditor', async () => {
      const invalidCases = [
        { sets: 'not-an-array' },
        { sets: Array.from({ length: 101 }, (_, i) => makeSet({ id: `s-${i}`, commands: [] })) },
        {
          sets: [
            {
              id: 's-1',
              name: 'Bad Hex',
              commands: [
                { id: 'c1', name: 'Bad', order: 0, delay: 0, type: 'hex', content: 'A', appendLineEnding: 'None' },
              ],
            },
          ],
        },
        {
          sets: [
            {
              id: 's-1',
              name: 'Bad Ending',
              commands: [
                { id: 'c1', name: 'Bad', order: 0, delay: 0, type: 'string', content: 'AT', appendLineEnding: 'CRLF' },
              ],
            },
          ],
        },
        {
          sets: [
            {
              id: 's-1',
              name: 'Bad Baud',
              commands: [
                {
                  id: 'c1',
                  name: 'Baud',
                  order: 0,
                  delay: 0,
                  type: 'string',
                  content: '',
                  appendLineEnding: 'None',
                  kind: 'setParams',
                  baudRate: 9_000_000,
                },
              ],
            },
          ],
        },
      ];

      for (const payload of invalidCases) {
        await expect(
          executePluginCommandWorkspaceApi('commands.saveSets', payload, {
            pluginId: PLUGIN_ID,
            manifest: makeManifest(),
            grantedPermissions: ['commands:write'],
          }),
        ).rejects.toThrow();
      }
      expect(mockConfig.setConfig).not.toHaveBeenCalled();
    });

    it('rejects when UI editor currently has unsaved dirty draft', async () => {
      const initial = makeSet({ id: 'set-ui', name: 'UI Set' });
      useAppStore.getState().setConfig({ revision: 2, sendCommandSets: [initial] });
      useRuleStore.getState().setSendCommandSets([initial]);
      updateEntityDraft<SendCommandSet>('sendCommandSets', 'set-ui', { name: 'Edited in UI' });
      expect(getEntityEditorSnapshot('sendCommandSets').dirty).toBe(true);

      await expect(
        executePluginCommandWorkspaceApi(
          'commands.saveSets',
          { sets: [makeSet({ id: 'set-plugin', name: 'Plugin Set', commands: [] })] },
          {
            pluginId: PLUGIN_ID,
            manifest: makeManifest(),
            grantedPermissions: ['commands:write'],
          },
        ),
      ).rejects.toThrow('命令集当前存在未保存的界面草稿，请先保存或放弃');
      expect(mockConfig.setConfig).not.toHaveBeenCalled();
      expect(getEntityEditorSnapshot<SendCommandSet>('sendCommandSets').items[0].name).toBe('Edited in UI');
    });

    it('rolls back draft via discardEntityDraft when backend save fails', async () => {
      const baseline = makeSet({ id: 'set-orig', name: 'Original' });
      useAppStore.getState().setConfig({ revision: 3, sendCommandSets: [baseline] });
      useRuleStore.getState().setSendCommandSets([baseline]);
      mockConfig.setConfig.mockResolvedValueOnce(false);

      await expect(
        executePluginCommandWorkspaceApi(
          'commands.saveSets',
          { sets: [makeSet({ id: 'set-new', name: 'Replacement', commands: [] })] },
          {
            pluginId: PLUGIN_ID,
            manifest: makeManifest(),
            grantedPermissions: ['commands:write'],
          },
        ),
      ).rejects.toThrow();

      const snap = getEntityEditorSnapshot<SendCommandSet>('sendCommandSets');
      expect(snap.dirty).toBe(false);
      expect(snap.items.map((s) => s.id)).toEqual(['set-orig']);
    });

    it('rejects when another save is already in flight and preserves concurrent user edits on failure', async () => {
      const baseline = makeSet({ id: 'set-orig', name: 'Original' });
      useAppStore.getState().setConfig({ revision: 4, sendCommandSets: [baseline] });
      useRuleStore.getState().setSendCommandSets([baseline]);

      let resolveSetConfig!: (ok: boolean) => void;
      mockConfig.setConfig.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => { resolveSetConfig = resolve; }),
      );

      const firstSave = executePluginCommandWorkspaceApi(
        'commands.saveSets',
        { sets: [makeSet({ id: 'set-plugin-1', name: 'Plugin 1', commands: [] })] },
        {
          pluginId: PLUGIN_ID,
          manifest: makeManifest(),
          grantedPermissions: ['commands:write'],
        },
      );

      // Flush until setConfig is awaiting persistence (saving === true)
      await Promise.resolve();
      await Promise.resolve();
      expect(getEntityEditorSnapshot('sendCommandSets').saving).toBe(true);

      // A concurrent plugin save must be rejected while saving === true
      await expect(
        executePluginCommandWorkspaceApi(
          'commands.saveSets',
          { sets: [makeSet({ id: 'set-plugin-2', name: 'Plugin 2', commands: [] })] },
          {
            pluginId: PLUGIN_ID,
            manifest: makeManifest(),
            grantedPermissions: ['commands:write'],
          },
        ),
      ).rejects.toThrow('命令集当前存在未保存的界面草稿，请先保存或放弃');

      // Meanwhile, user edits the draft concurrently before the backend save fails
      updateEntityDraft<SendCommandSet>('sendCommandSets', 'set-plugin-1', { name: 'User Concurrent Edit' });
      resolveSetConfig(false);

      await expect(firstSave).rejects.toThrow();

      // Rollback must NOT discard the user's concurrent edit
      const snap = getEntityEditorSnapshot<SendCommandSet>('sendCommandSets');
      expect(snap.dirty).toBe(true);
      expect(snap.items[0].name).toBe('User Concurrent Edit');
    });
  });

  describe('workspace.activePort', () => {
    it('reports active serial port state and mode', async () => {
      useAppStore.setState({
        ports: [
          { id: 'COM5', name: 'COM5', status: 'connected', type: 'real', isHidden: false, mode: 'tty' },
        ],
        tabs: [
          { id: 'tab-serial', kind: 'serial', portId: 'COM5', title: 'COM5', isPinned: false, splitPaneId: 'main' },
        ],
        activeTabId: 'tab-serial',
      });

      const res = await executePluginCommandWorkspaceApi('workspace.activePort', null, {
        pluginId: PLUGIN_ID,
        manifest: makeManifest(),
        grantedPermissions: ['workspace:read'],
      });

      expect(res).toEqual({
        portId: 'COM5',
        tabId: 'tab-serial',
        tabKind: 'serial',
        connected: true,
        mode: 'tty',
      });
    });

    it('reports plugin tab boundPortId and null port for replay tab', async () => {
      useAppStore.setState({
        ports: [
          { id: 'COM3', name: 'COM3', status: 'disconnected', type: 'real', isHidden: false },
        ],
        tabs: [
          {
            id: 'tab-plugin',
            kind: 'plugin',
            title: 'Inspector',
            isPinned: false,
            splitPaneId: 'main',
            pluginId: PLUGIN_ID,
            installGeneration: 'g1',
            viewId: 'inspector',
            boundPortId: 'COM3',
            instanceKey: 'k1',
            restoreOnStartup: false,
          },
          {
            id: 'tab-replay',
            kind: 'replay',
            title: 'Replay',
            isPinned: false,
            splitPaneId: 'main',
            sessionId: 's1',
            trackId: 't1',
          },
        ],
        activeTabId: 'tab-plugin',
      });

      await expect(
        executePluginCommandWorkspaceApi('workspace.activePort', null, {
          pluginId: PLUGIN_ID,
          manifest: makeManifest(),
          grantedPermissions: ['workspace:read'],
        }),
      ).resolves.toEqual({
        portId: 'COM3',
        tabId: 'tab-plugin',
        tabKind: 'plugin',
        connected: false,
        mode: 'trx',
      });

      useAppStore.setState({ activeTabId: 'tab-replay' });

      await expect(
        executePluginCommandWorkspaceApi('workspace.activePort', null, {
          pluginId: PLUGIN_ID,
          manifest: makeManifest(),
          grantedPermissions: ['workspace:read'],
        }),
      ).resolves.toEqual({
        portId: null,
        tabId: 'tab-replay',
        tabKind: 'replay',
        connected: false,
        mode: null,
      });
    });

    it('rejects workspace.activePort without workspace:read permission', async () => {
      await expect(
        executePluginCommandWorkspaceApi('workspace.activePort', null, {
          pluginId: PLUGIN_ID,
          manifest: makeManifest(),
          grantedPermissions: [],
        }),
      ).rejects.toThrow(/workspace:read/);
    });
  });
});
