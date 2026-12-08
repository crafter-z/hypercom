import type { CommandStepKind, LineEnding, PluginManifestView, SendCommand, SendCommandSet } from '../types';
import { getActivePortId, useAppStore } from '../stores/useAppStore';
import { useRuleStore } from '../stores/useRuleStore';
import { executeQuickCommand } from './commandExecution';
import { orderedCommands, renumberCommands } from './commandOrder';
import {
  COMMAND_BAUD_RATE,
  COMMAND_DELAY_MS,
  getCommandStepKind,
  isExecutableCommand,
  validateCommandStep,
} from './commandSteps';
import { discardEntityDraft, getEntityEditorDraftVersion, getEntityEditorSnapshot, replaceEntityDraft, saveEntityDraft } from './entityEditor';
import { checkOpAllowed, checkPortScope } from './pluginRpc';
import { LINE_ENDING_VALUES } from './sendUtils';

export const PLUGIN_COMMAND_WORKSPACE_OPS = [
  'commands.listSets',
  'commands.getActiveSet',
  'commands.sendSaved',
  'commands.saveSets',
  'workspace.activePort',
] as const;

export type PluginCommandWorkspaceOp = (typeof PLUGIN_COMMAND_WORKSPACE_OPS)[number];

export interface PluginCommandWorkspaceContext {
  pluginId: string;
  manifest: PluginManifestView | null;
  grantedPermissions: string[];
}

const MAX_ID_CHARS = 128;
const MAX_NAME_CHARS = 256;
const MAX_CONTENT_CHARS = 1024 * 1024;
const MAX_COMMAND_SETS = 100;
const MAX_TOTAL_COMMANDS = 2000;
const MAX_REPEAT_COUNT = 1_000_000;

export function isPluginCommandWorkspaceOp(op: string): op is PluginCommandWorkspaceOp {
  return (PLUGIN_COMMAND_WORKSPACE_OPS as readonly string[]).includes(op);
}

function deepClone<T>(value: T): T {
  try {
    if (typeof structuredClone === 'function') return structuredClone(value);
  } catch {
    // Fall back to JSON clone when a store/test wraps items in non-cloneable proxies.
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneCommandSet(set: SendCommandSet): SendCommandSet {
  const cloned = deepClone(set);
  return {
    ...cloned,
    commands: orderedCommands(cloned.commands),
  };
}

function requirePlainObject(value: unknown, message = '参数必须是对象'): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(message);
  }
  return value as Record<string, unknown>;
}

function requireNonEmptyId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_ID_CHARS) {
    throw new Error(`参数 ${field} 必须是 1..${MAX_ID_CHARS} 字符的非空字符串`);
  }
  return value;
}

function requireCommandName(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_NAME_CHARS) {
    throw new Error(`参数 ${field} 必须是 1..${MAX_NAME_CHARS} 字符的非空字符串`);
  }
  return value;
}

function optionalPortId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_ID_CHARS) {
    throw new Error(`参数 portId 必须是 <= ${MAX_ID_CHARS} 字符的字符串或 null`);
  }
  return value.trim().length > 0 ? value : null;
}

function validateAndNormalizeCommand(raw: unknown, setIndex: number, cmdIndex: number, seenIds: Set<string>): SendCommand {
  const prefix = `sets[${setIndex}].commands[${cmdIndex}]`;
  const obj = requirePlainObject(raw, `${prefix} 必须是对象`);
  const id = requireNonEmptyId(obj.id, `${prefix}.id`);
  if (seenIds.has(id)) {
    throw new Error(`${prefix}.id 重复: ${id}`);
  }
  seenIds.add(id);

  const name = requireCommandName(obj.name, `${prefix}.name`);

  if (typeof obj.content !== 'string' || obj.content.length > MAX_CONTENT_CHARS) {
    throw new Error(`${prefix}.content 必须是合法字符串`);
  }
  if (typeof obj.order !== 'number' || !Number.isInteger(obj.order) || obj.order < 0) {
    throw new Error(`${prefix}.order 必须是非负整数`);
  }
  if (
    typeof obj.delay !== 'number' ||
    !Number.isFinite(obj.delay) ||
    obj.delay < COMMAND_DELAY_MS[0] ||
    obj.delay > COMMAND_DELAY_MS[1]
  ) {
    throw new Error(`${prefix}.delay 必须在 ${COMMAND_DELAY_MS[0]}..${COMMAND_DELAY_MS[1]} 范围内`);
  }
  if (obj.type !== 'string' && obj.type !== 'hex') {
    throw new Error(`${prefix}.type 必须为 'string' 或 'hex'`);
  }
  if (
    typeof obj.appendLineEnding !== 'string' ||
    !(LINE_ENDING_VALUES as readonly string[]).includes(obj.appendLineEnding)
  ) {
    throw new Error(`${prefix}.appendLineEnding 无效`);
  }

  let kind: CommandStepKind | undefined;
  if (obj.kind !== undefined) {
    if (obj.kind !== 'send' && obj.kind !== 'setParams') {
      throw new Error(`${prefix}.kind 必须为 'send' 或 'setParams'`);
    }
    kind = obj.kind;
  }

  let baudRate: number | undefined;
  if (obj.baudRate !== undefined) {
    if (
      typeof obj.baudRate !== 'number' ||
      !Number.isInteger(obj.baudRate) ||
      obj.baudRate < COMMAND_BAUD_RATE[0] ||
      obj.baudRate > COMMAND_BAUD_RATE[1]
    ) {
      throw new Error(`${prefix}.baudRate 必须为 ${COMMAND_BAUD_RATE[0]}..${COMMAND_BAUD_RATE[1]} 的整数`);
    }
    baudRate = obj.baudRate;
  }
  if (kind === 'setParams' && baudRate === undefined) {
    throw new Error(`${prefix}.baudRate 在 setParams 步骤中必填`);
  }

  const command: SendCommand = {
    ...(kind !== undefined ? { kind } : {}),
    ...(baudRate !== undefined ? { baudRate } : {}),
    id,
    name,
    order: obj.order,
    delay: obj.delay,
    type: obj.type,
    content: obj.content,
    appendLineEnding: obj.appendLineEnding as LineEnding,
  };

  const stepError = validateCommandStep(command);
  if (stepError) {
    throw new Error(`${prefix} 校验失败: ${stepError}`);
  }
  return command;
}

function validateAndNormalizeSets(rawSets: unknown): SendCommandSet[] {
  if (!Array.isArray(rawSets)) {
    throw new Error('参数 sets 必须是数组');
  }
  if (rawSets.length > MAX_COMMAND_SETS) {
    throw new Error(`命令集数量超过 ${MAX_COMMAND_SETS} 上限`);
  }

  const seenSetIds = new Set<string>();
  let totalCommands = 0;

  return rawSets.map((rawSet, setIndex) => {
    const prefix = `sets[${setIndex}]`;
    const obj = requirePlainObject(rawSet, `${prefix} 必须是对象`);
    const id = requireNonEmptyId(obj.id, `${prefix}.id`);
    if (seenSetIds.has(id)) {
      throw new Error(`${prefix}.id 重复: ${id}`);
    }
    seenSetIds.add(id);

    const name = requireCommandName(obj.name, `${prefix}.name`);

    if (obj.schemaVersion !== undefined && obj.schemaVersion !== 2) {
      throw new Error(`${prefix}.schemaVersion 不受支持`);
    }
    if (obj.isLoop !== undefined && typeof obj.isLoop !== 'boolean') {
      throw new Error(`${prefix}.isLoop 必须为布尔值`);
    }
    if (
      obj.loopDelay !== undefined &&
      (typeof obj.loopDelay !== 'number' || !Number.isFinite(obj.loopDelay) || obj.loopDelay < 0 || obj.loopDelay > COMMAND_DELAY_MS[1])
    ) {
      throw new Error(`${prefix}.loopDelay 必须在 0..${COMMAND_DELAY_MS[1]} 范围内`);
    }
    if (
      obj.repeatCount !== undefined &&
      (typeof obj.repeatCount !== 'number' || !Number.isInteger(obj.repeatCount) || obj.repeatCount < 0 || obj.repeatCount > MAX_REPEAT_COUNT)
    ) {
      throw new Error(`${prefix}.repeatCount 必须为 0..${MAX_REPEAT_COUNT} 的整数`);
    }
    if (!Array.isArray(obj.commands)) {
      throw new Error(`${prefix}.commands 必须是数组`);
    }

    totalCommands += obj.commands.length;
    if (totalCommands > MAX_TOTAL_COMMANDS) {
      throw new Error(`命令总条数超过 ${MAX_TOTAL_COMMANDS} 上限`);
    }

    const seenCmdIds = new Set<string>();
    const commands = renumberCommands(
      obj.commands.map((rawCmd, cmdIndex) => validateAndNormalizeCommand(rawCmd, setIndex, cmdIndex, seenCmdIds)),
    );
    const hasSetParams = commands.some((cmd) => cmd.kind === 'setParams');

    return {
      ...(obj.schemaVersion === 2 || hasSetParams ? { schemaVersion: 2 as const } : {}),
      id,
      name,
      commands,
      isLoop: obj.isLoop ?? false,
      loopDelay: obj.loopDelay ?? 0,
      repeatCount: obj.repeatCount ?? 0,
    };
  });
}

function handleListSets(): SendCommandSet[] {
  return useRuleStore.getState().sendCommandSets.map(cloneCommandSet);
}

function handleGetActiveSet(): { activeSetId: string | null; set: SendCommandSet | null } {
  const { activeSendCommandSetId, sendCommandSets } = useRuleStore.getState();
  const activeSetId = activeSendCommandSetId ?? null;
  const activeSet = activeSetId ? sendCommandSets.find((item) => item.id === activeSetId) ?? null : null;
  return {
    activeSetId,
    set: activeSet ? cloneCommandSet(activeSet) : null,
  };
}

async function handleSendSaved(
  args: unknown,
  context: PluginCommandWorkspaceContext,
): Promise<{ executed: boolean; portId: string; setId: string; commandId: string }> {
  const obj = requirePlainObject(args);
  const setId = requireNonEmptyId(obj.setId, 'setId');
  const commandId = requireNonEmptyId(obj.commandId, 'commandId');
  const explicitPortId = optionalPortId(obj.portId);

  const portId = explicitPortId ?? getActivePortId(useAppStore.getState());
  if (!portId) {
    throw new Error('无可用目标串口');
  }

  const commandSet = useRuleStore.getState().sendCommandSets.find((item) => item.id === setId);
  if (!commandSet) {
    throw new Error(`未找到命令集: ${setId}`);
  }
  const command = commandSet.commands.find((item) => item.id === commandId);
  if (!command) {
    throw new Error(`未找到命令: ${commandId}`);
  }
  if (!isExecutableCommand(command)) {
    throw new Error(`不支持执行的命令类型: ${String(command.kind)}`);
  }

  const stepKind = getCommandStepKind(command);
  const requiredSerialPerm = stepKind === 'setParams' ? 'serial:control' : 'serial:send';
  if (!context.grantedPermissions.includes(requiredSerialPerm)) {
    throw new Error(`插件未授予 ${requiredSerialPerm} 权限`);
  }

  const scopeError = checkPortScope(context.manifest, portId);
  if (scopeError) {
    throw new Error(scopeError);
  }

  const executed = await executeQuickCommand(portId, command);
  return { executed, portId, setId, commandId };
}

async function handleSaveSets(args: unknown): Promise<{ saved: true; count: number }> {
  const obj = requirePlainObject(args);
  const validatedSets = validateAndNormalizeSets(obj.sets);

  const snapshot = getEntityEditorSnapshot('sendCommandSets');
  if (snapshot.dirty || snapshot.saving) {
    throw new Error('命令集当前存在未保存的界面草稿，请先保存或放弃');
  }

  replaceEntityDraft('sendCommandSets', validatedSets, snapshot.version);
  const writtenVersion = getEntityEditorDraftVersion('sendCommandSets');
  try {
    const saved = await saveEntityDraft('sendCommandSets');
    if (!saved) {
      const errorKey = getEntityEditorSnapshot('sendCommandSets').error;
      throw new Error(errorKey || '保存命令集失败');
    }
  } catch (error) {
    if (getEntityEditorDraftVersion('sendCommandSets') === writtenVersion) {
      discardEntityDraft('sendCommandSets');
    }
    throw error;
  }

  return { saved: true, count: validatedSets.length };
}

function handleActivePort(): {
  portId: string | null;
  tabId: string | null;
  tabKind: 'serial' | 'plugin' | 'replay' | null;
  connected: boolean;
  mode: 'trx' | 'tty' | null;
} {
  const state = useAppStore.getState();
  const activeTab = state.activeTabId ? state.tabs.find((t) => t.id === state.activeTabId) ?? null : null;
  const portId = getActivePortId(state);
  const port = portId ? state.ports.find((p) => p.id === portId) ?? null : null;

  return {
    portId,
    tabId: activeTab?.id ?? null,
    tabKind: activeTab?.kind ?? null,
    connected: port?.status === 'connected',
    mode: port ? (port.mode === 'tty' ? 'tty' : 'trx') : null,
  };
}

export async function executePluginCommandWorkspaceApi(
  op: string,
  args: unknown,
  context: PluginCommandWorkspaceContext,
): Promise<unknown> {
  if (!isPluginCommandWorkspaceOp(op)) {
    throw new Error(`未知命令或工作区 API: ${op}`);
  }

  const denied = checkOpAllowed(op, context.grantedPermissions, args);
  if (denied) {
    throw new Error(denied);
  }

  switch (op) {
    case 'commands.listSets':
      return handleListSets();
    case 'commands.getActiveSet':
      return handleGetActiveSet();
    case 'commands.sendSaved':
      return handleSendSaved(args, context);
    case 'commands.saveSets':
      return handleSaveSets(args);
    case 'workspace.activePort':
      return handleActivePort();
  }
}
