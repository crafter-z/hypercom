import { describe, expect, it } from 'vitest';
import type { HighlightRuleSet, SendCommandSet } from '../types';
import {
  buildRuleSetExportFileName,
  deduplicateRuleSetName,
  parseCommandSetBundle,
  parseHighlightSetBundle,
  RULESET_BUNDLE_APP,
  RULESET_BUNDLE_VERSION,
  serializeCommandSetBundle,
  serializeHighlightSetBundle,
} from './ruleSetTransfer';

const t = (key: string) => key;

describe('ruleSetTransfer', () => {
  it('round-trips a command rule set, normalizes order, and assigns fresh UUIDs', () => {
    const source: SendCommandSet = {
      id: 'orig-set-id',
      schemaVersion: 2,
      name: 'Modbus Init',
      isLoop: true,
      loopDelay: 500,
      repeatCount: 3,
      commands: [
        {
          id: 'cmd-b',
          kind: 'send',
          name: 'Query',
          order: 1,
          delay: 100,
          type: 'hex',
          content: '01 03 00 00 00 02 C4 0B',
          appendLineEnding: 'None',
        },
        {
          id: 'cmd-a',
          kind: 'setParams',
          baudRate: 115200,
          name: 'Switch Baud',
          order: 0,
          delay: 50,
          type: 'string',
          content: '',
          appendLineEnding: 'None',
        },
      ],
    };

    const json = serializeCommandSetBundle(source);
    const parsedEnvelope = JSON.parse(json) as { app: string; kind: string; version: number; ruleSet: Record<string, unknown> };
    expect(parsedEnvelope.app).toBe(RULESET_BUNDLE_APP);
    expect(parsedEnvelope.kind).toBe('sendCommandSet');
    expect(parsedEnvelope.version).toBe(RULESET_BUNDLE_VERSION);
    expect(parsedEnvelope.ruleSet.id).toBeUndefined();

    const imported = parseCommandSetBundle(json, ['Other Set'], t);
    expect(imported.id).not.toBe(source.id);
    expect(imported.name).toBe('Modbus Init');
    expect(imported.schemaVersion).toBe(2);
    expect(imported.isLoop).toBe(true);
    expect(imported.loopDelay).toBe(500);
    expect(imported.repeatCount).toBe(3);
    expect(imported.commands).toHaveLength(2);
    expect(imported.commands[0].kind).toBe('setParams');
    expect(imported.commands[0].baudRate).toBe(115200);
    expect(imported.commands[0].order).toBe(0);
    expect(imported.commands[0].id).not.toBe('cmd-a');
    expect(imported.commands[1].name).toBe('Query');
    expect(imported.commands[1].order).toBe(1);
    expect(imported.commands[1].id).not.toBe('cmd-b');
  });

  it('round-trips a highlight rule set and assigns fresh UUIDs', () => {
    const source: HighlightRuleSet = {
      id: 'hl-orig',
      name: 'Boot Logs',
      isEnabled: false,
      rules: [
        {
          id: 'r1',
          name: 'Error',
          pattern: 'ERR.*',
          isRegex: true,
          color: '#ff4444',
          bold: true,
          italic: false,
        },
      ],
    };

    const json = serializeHighlightSetBundle(source);
    const imported = parseHighlightSetBundle(json, [], t);
    expect(imported.id).not.toBe(source.id);
    expect(imported.name).toBe('Boot Logs');
    expect(imported.isEnabled).toBe(false);
    expect(imported.rules).toHaveLength(1);
    expect(imported.rules[0]).toMatchObject({
      name: 'Error',
      pattern: 'ERR.*',
      isRegex: true,
      color: '#ff4444',
      bold: true,
      italic: false,
    });
    expect(imported.rules[0].id).not.toBe('r1');
  });

  it('disambiguates colliding ruleset names on import', () => {
    expect(deduplicateRuleSetName('AT', [])).toBe('AT');
    expect(deduplicateRuleSetName('AT', ['AT'])).toBe('AT (2)');
    expect(deduplicateRuleSetName('AT', ['AT', 'AT (2)'])).toBe('AT (3)');
  });

  it('rejects malformed, wrong-kind, unsupported-version, and unsafe payloads', () => {
    expect(() => parseCommandSetBundle('{bad json', [], t)).toThrow('ruleSetTransfer.invalidJson');
    expect(() => parseCommandSetBundle(JSON.stringify({ app: 'other', kind: 'sendCommandSet', version: 1, ruleSet: {} }), [], t))
      .toThrow('ruleSetTransfer.invalidFile');
    expect(() => parseCommandSetBundle(JSON.stringify({ app: 'hypercom', kind: 'sendCommandSet', version: 99, ruleSet: {} }), [], t))
      .toThrow('ruleSetTransfer.unsupportedVersion');

    const highlightJson = serializeHighlightSetBundle({
      id: 'h1', name: 'Highlight', isEnabled: true, rules: [],
    });
    expect(() => parseCommandSetBundle(highlightJson, [], t)).toThrow('ruleSetTransfer.wrongKind');

    const commandJson = serializeCommandSetBundle({
      id: 'c1', name: 'Cmds', isLoop: false, loopDelay: 0, repeatCount: 0, commands: [],
    });
    expect(() => parseHighlightSetBundle(commandJson, [], t)).toThrow('ruleSetTransfer.wrongKind');

    const badHexBundle = JSON.stringify({
      app: 'hypercom',
      kind: 'sendCommandSet',
      version: 1,
      ruleSet: {
        name: 'Bad Hex',
        isLoop: false,
        loopDelay: 0,
        repeatCount: 0,
        commands: [{ name: 'Step', order: 0, delay: 0, type: 'hex', content: 'ZZ', appendLineEnding: 'None' }],
      },
    });
    expect(() => parseCommandSetBundle(badHexBundle, [], t)).toThrow('editor.invalidHex');

    const badRegexBundle = JSON.stringify({
      app: 'hypercom',
      kind: 'highlightRuleSet',
      version: 1,
      ruleSet: {
        name: 'ReDoS',
        isEnabled: true,
        rules: [{ name: 'Evil', pattern: '(a+)+$', isRegex: true, color: '#ff0000', bold: false, italic: false }],
      },
    });
    expect(() => parseHighlightSetBundle(badRegexBundle, [], t)).toThrow('editor.invalidRegex');

    const unsafeColorBundle = JSON.stringify({
      app: 'hypercom',
      kind: 'highlightRuleSet',
      version: 1,
      ruleSet: {
        name: 'Bad Color',
        isEnabled: true,
        rules: [{ name: 'XSS', pattern: 'ok', isRegex: false, color: 'red; background:url(x)', bold: false, italic: false }],
      },
    });
    expect(() => parseHighlightSetBundle(unsafeColorBundle, [], t)).toThrow('ruleSetTransfer.invalidFile');
  });

  it('sanitizes exported file names', () => {
    expect(buildRuleSetExportFileName('hypercom-command-set', 'AT / Boot:Init?'))
      .toBe('hypercom-command-set-AT - Boot-Init.json');
    expect(buildRuleSetExportFileName('hypercom-highlight-set', '   '))
      .toBe('hypercom-highlight-set-ruleset.json');
  });
});
