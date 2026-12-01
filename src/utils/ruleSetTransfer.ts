import type {
  CommandStepKind,
  HighlightRule,
  HighlightRuleSet,
  LineEnding,
  SendCommand,
  SendCommandSet,
} from '../types';
import { clampNumber } from './clampNumber';
import { orderedCommands, renumberCommands } from './commandOrder';
import { validateCommandSetSteps } from './commandSteps';
import { safeCssColor } from './cssColor';
import { isSafeRegexPattern } from './safeRegex';

export const RULESET_BUNDLE_APP = 'hypercom';
export const RULESET_BUNDLE_VERSION = 1;

export type RuleSetBundleKind = 'sendCommandSet' | 'highlightRuleSet';

export interface ExportedSendCommand {
  kind?: CommandStepKind;
  baudRate?: number;
  name: string;
  order: number;
  delay: number;
  type: 'string' | 'hex';
  content: string;
  appendLineEnding: LineEnding;
}

export interface ExportedSendCommandSet {
  schemaVersion?: 2;
  name: string;
  isLoop: boolean;
  loopDelay: number;
  repeatCount: number;
  commands: ExportedSendCommand[];
}

export interface ExportedHighlightRule {
  name: string;
  pattern: string;
  isRegex: boolean;
  color: string;
  bold: boolean;
  italic: boolean;
}

export interface ExportedHighlightRuleSet {
  name: string;
  isEnabled: boolean;
  rules: ExportedHighlightRule[];
}

export interface RuleSetBundle<K extends RuleSetBundleKind = RuleSetBundleKind> {
  app: typeof RULESET_BUNDLE_APP;
  kind: K;
  version: typeof RULESET_BUNDLE_VERSION;
  exportedAt: string;
  ruleSet: K extends 'sendCommandSet' ? ExportedSendCommandSet : ExportedHighlightRuleSet;
}

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

const LOOP_DELAY_MAX_MS = 3_600_000;
const REPEAT_COUNT_MAX = 1_000_000;
const DEFAULT_HIGHLIGHT_COLOR = '#ff6b6b';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Disambiguate an imported ruleset name against existing rulesets in the draft
 * so dropdowns and lists remain distinguishable.
 */
export function deduplicateRuleSetName(baseName: string, existingNames: Iterable<string>): string {
  const trimmed = baseName.trim();
  const taken = new Set(Array.from(existingNames, name => name.trim()));
  if (!taken.has(trimmed)) return trimmed;
  let suffix = 2;
  while (taken.has(`${trimmed} (${suffix})`)) suffix += 1;
  return `${trimmed} (${suffix})`;
}

/** Build a safe default filename for exporting an individual ruleset. */
export function buildRuleSetExportFileName(prefix: string, name: string): string {
  const safeName = name
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'ruleset';
  return `${prefix}-${safeName}.json`;
}

/** Serialize a SendCommandSet into a shareable JSON bundle (strips local UUIDs). */
export function serializeCommandSetBundle(set: SendCommandSet): string {
  const commands: ExportedSendCommand[] = renumberCommands(orderedCommands(set.commands)).map(cmd => {
    const exported: ExportedSendCommand = {
      name: cmd.name,
      order: cmd.order,
      delay: cmd.delay,
      type: cmd.type,
      content: cmd.content,
      appendLineEnding: cmd.appendLineEnding,
    };
    if (cmd.kind !== undefined) exported.kind = cmd.kind;
    if (cmd.kind === 'setParams' && cmd.baudRate !== undefined) exported.baudRate = cmd.baudRate;
    return exported;
  });

  const ruleSet: ExportedSendCommandSet = {
    ...(set.schemaVersion !== undefined ? { schemaVersion: set.schemaVersion } : {}),
    name: set.name,
    isLoop: set.isLoop,
    loopDelay: set.loopDelay,
    repeatCount: set.repeatCount ?? 0,
    commands,
  };

  const bundle: RuleSetBundle<'sendCommandSet'> = {
    app: RULESET_BUNDLE_APP,
    kind: 'sendCommandSet',
    version: RULESET_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    ruleSet,
  };
  return JSON.stringify(bundle, null, 2);
}

/** Serialize a HighlightRuleSet into a shareable JSON bundle (strips local UUIDs). */
export function serializeHighlightSetBundle(set: HighlightRuleSet): string {
  const rules: ExportedHighlightRule[] = set.rules.map(rule => ({
    name: rule.name,
    pattern: rule.pattern,
    isRegex: rule.isRegex,
    color: rule.color ?? DEFAULT_HIGHLIGHT_COLOR,
    bold: Boolean(rule.bold),
    italic: Boolean(rule.italic),
  }));

  const bundle: RuleSetBundle<'highlightRuleSet'> = {
    app: RULESET_BUNDLE_APP,
    kind: 'highlightRuleSet',
    version: RULESET_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    ruleSet: {
      name: set.name,
      isEnabled: set.isEnabled,
      rules,
    },
  };
  return JSON.stringify(bundle, null, 2);
}

function parseBundleEnvelope<K extends RuleSetBundleKind>(
  raw: string,
  expectedKind: K,
  t: TranslateFn,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(t('ruleSetTransfer.invalidJson'));
  }
  if (!isPlainRecord(parsed) || parsed.app !== RULESET_BUNDLE_APP) {
    throw new Error(t('ruleSetTransfer.invalidFile'));
  }
  if (typeof parsed.version !== 'number' || !Number.isInteger(parsed.version) || parsed.version < 1) {
    throw new Error(t('ruleSetTransfer.invalidFile'));
  }
  if (parsed.version > RULESET_BUNDLE_VERSION) {
    throw new Error(t('ruleSetTransfer.unsupportedVersion'));
  }
  if (parsed.kind !== expectedKind) {
    if (parsed.kind === 'sendCommandSet' || parsed.kind === 'highlightRuleSet') {
      throw new Error(t('ruleSetTransfer.wrongKind'));
    }
    throw new Error(t('ruleSetTransfer.invalidFile'));
  }
  if (!isPlainRecord(parsed.ruleSet)) {
    throw new Error(t('ruleSetTransfer.invalidFile'));
  }
  return parsed.ruleSet;
}

/** Validate and normalize an imported SendCommandSet bundle with fresh UUIDs. */
export function parseCommandSetBundle(
  raw: string,
  existingNames: Iterable<string>,
  t: TranslateFn,
): SendCommandSet {
  const data = parseBundleEnvelope(raw, 'sendCommandSet', t);
  if (typeof data.name !== 'string' || !data.name.trim()) {
    throw new Error(t('editor.invalidEntity'));
  }
  if (data.schemaVersion !== undefined && data.schemaVersion !== 2) {
    throw new Error(t('editor.unsupportedCommandVersion'));
  }
  if (typeof data.isLoop !== 'boolean') {
    throw new Error(t('ruleSetTransfer.invalidFile'));
  }
  if (typeof data.loopDelay !== 'number' || !Number.isFinite(data.loopDelay)) {
    throw new Error(t('ruleSetTransfer.invalidFile'));
  }
  if (data.repeatCount !== undefined && (typeof data.repeatCount !== 'number' || !Number.isFinite(data.repeatCount))) {
    throw new Error(t('ruleSetTransfer.invalidFile'));
  }
  if (!Array.isArray(data.commands)) {
    throw new Error(t('ruleSetTransfer.invalidFile'));
  }

  const rawCommands: SendCommand[] = data.commands.map((item, idx) => {
    if (!isPlainRecord(item) || typeof item.name !== 'string') {
      throw new Error(t('ruleSetTransfer.invalidFile'));
    }
    if (item.kind !== undefined && typeof item.kind !== 'string') {
      throw new Error(t('ruleSetTransfer.invalidFile'));
    }
    if (item.delay !== undefined && (typeof item.delay !== 'number' || !Number.isFinite(item.delay))) {
      throw new Error(t('ruleSetTransfer.invalidFile'));
    }
    if (item.order !== undefined && (typeof item.order !== 'number' || !Number.isFinite(item.order))) {
      throw new Error(t('ruleSetTransfer.invalidFile'));
    }

    const kind = item.kind as CommandStepKind | undefined;
    const isParams = kind === 'setParams';
    const cmdType = item.type === 'string' || item.type === 'hex'
      ? item.type
      : (isParams ? 'string' : item.type);
    const content = typeof item.content === 'string'
      ? item.content
      : (isParams && item.content === undefined ? '' : item.content);
    const appendLineEnding = typeof item.appendLineEnding === 'string'
      ? item.appendLineEnding
      : (item.appendLineEnding === undefined ? 'None' : item.appendLineEnding);

    if (typeof cmdType !== 'string' || typeof content !== 'string' || typeof appendLineEnding !== 'string') {
      throw new Error(t('editor.invalidCommandStep'));
    }

    const command: SendCommand = {
      id: crypto.randomUUID(),
      name: item.name,
      order: typeof item.order === 'number' ? Math.trunc(item.order) : idx,
      delay: item.delay !== undefined ? clampNumber(String(item.delay), 0, LOOP_DELAY_MAX_MS) : 0,
      type: cmdType as 'string' | 'hex',
      content,
      appendLineEnding: appendLineEnding as LineEnding,
    };
    if (kind !== undefined) command.kind = kind;
    if (typeof item.baudRate === 'number' && Number.isFinite(item.baudRate)) {
      command.baudRate = item.baudRate;
    } else if (item.baudRate !== undefined) {
      throw new Error(t('editor.invalidStepBaudRate'));
    }
    return command;
  });

  const normalized: SendCommandSet = {
    ...(data.schemaVersion === 2 ? { schemaVersion: 2 as const } : {}),
    id: crypto.randomUUID(),
    name: deduplicateRuleSetName(data.name, existingNames),
    isLoop: data.isLoop,
    loopDelay: clampNumber(String(data.loopDelay), 0, LOOP_DELAY_MAX_MS),
    repeatCount: data.repeatCount !== undefined ? clampNumber(String(data.repeatCount), 0, REPEAT_COUNT_MAX) : 0,
    commands: renumberCommands(orderedCommands(rawCommands)),
  };

  const stepError = validateCommandSetSteps(normalized);
  if (stepError) {
    throw new Error(t(stepError));
  }
  return normalized;
}

/** Validate and normalize an imported HighlightRuleSet bundle with fresh UUIDs. */
export function parseHighlightSetBundle(
  raw: string,
  existingNames: Iterable<string>,
  t: TranslateFn,
): HighlightRuleSet {
  const data = parseBundleEnvelope(raw, 'highlightRuleSet', t);
  if (typeof data.name !== 'string' || !data.name.trim()) {
    throw new Error(t('editor.invalidEntity'));
  }
  if (typeof data.isEnabled !== 'boolean') {
    throw new Error(t('ruleSetTransfer.invalidFile'));
  }
  if (!Array.isArray(data.rules)) {
    throw new Error(t('ruleSetTransfer.invalidFile'));
  }

  const rules: HighlightRule[] = data.rules.map(item => {
    if (!isPlainRecord(item)) {
      throw new Error(t('ruleSetTransfer.invalidFile'));
    }
    if (typeof item.name !== 'string' || typeof item.pattern !== 'string' || typeof item.isRegex !== 'boolean') {
      throw new Error(t('ruleSetTransfer.invalidFile'));
    }
    if (item.isRegex && !isSafeRegexPattern(item.pattern)) {
      throw new Error(t('editor.invalidRegex'));
    }

    let color = DEFAULT_HIGHLIGHT_COLOR;
    if (item.color !== undefined) {
      if (typeof item.color !== 'string') {
        throw new Error(t('ruleSetTransfer.invalidFile'));
      }
      if (item.color.trim().length > 0) {
        const safe = safeCssColor(item.color);
        if (!safe) throw new Error(t('ruleSetTransfer.invalidFile'));
        color = safe;
      }
    }

    if (item.bold !== undefined && typeof item.bold !== 'boolean') {
      throw new Error(t('ruleSetTransfer.invalidFile'));
    }
    if (item.italic !== undefined && typeof item.italic !== 'boolean') {
      throw new Error(t('ruleSetTransfer.invalidFile'));
    }

    return {
      id: crypto.randomUUID(),
      name: item.name,
      pattern: item.pattern,
      isRegex: item.isRegex,
      color,
      bold: Boolean(item.bold),
      italic: Boolean(item.italic),
    };
  });

  return {
    id: crypto.randomUUID(),
    name: deduplicateRuleSetName(data.name, existingNames),
    isEnabled: data.isEnabled,
    rules,
  };
}
