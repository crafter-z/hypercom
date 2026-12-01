import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open, save } from '@tauri-apps/plugin-dialog';
import {
  Archive, BookOpen, Check, Copy, FolderDown, FolderPlus, Globe, KeyRound,
  Lock, Play, PlugZap, Radio, RefreshCw, RotateCcw, ShieldAlert, Sparkles,
  Square, Terminal, Trash2, Unplug, Wrench,
} from 'lucide-react';
import { useAppStore } from '../../../stores/useAppStore';
import {
  controlService,
  eventService,
  type CliMcpEnvironmentDto,
  type CollaborationStatusDto,
  type ExportAgentKitResultDto,
  type InstallAgentSkillResultDto,
  type InvitePreviewDto,
  type PluginToolDescriptorDto,
  type RemoteClientDto,
  type RemoteInviteDto,
  type RemoteProfileSummaryDto,
} from '../../../services/tauri';
import type { RemoteRole } from '../../../types';
import { isRemotePort } from '../../../utils/portCapabilities';
import { writeClipboardText } from '../../../utils/clipboard';
import { notifyError, notifyInfo, notifySuccess } from '../../../stores/useToastStore';
import { openHelpCenter } from '../../../utils/help/helpNavigation';
import { SegmentedControl } from '../../shared/SegmentedControl';
import ConfirmDialog from '../../shared/ConfirmDialog';

type McpClientId = 'generic' | 'cursor' | 'claude' | 'codex' | 'antigravity';
type WorkbenchTab = 'mcp' | 'cli' | 'tools';

interface StaticMcpGroup {
  labelKey: string;
  items: readonly string[];
}

const STATIC_MCP_GROUPS: readonly StaticMcpGroup[] = [
  {
    labelKey: 'collaboration.workbench.staticSerial',
    items: [
      'get_host_info', 'list_ports', 'get_port_status', 'open_port', 'close_port',
      'set_serial_params', 'set_flow_control', 'read_recent_rx', 'send_serial',
      'request_serial', 'add_terminal_note',
    ],
  },
  {
    labelKey: 'collaboration.workbench.staticLoan',
    items: [
      'acquire_serial_loan', 'heartbeat_serial_loan', 'release_serial_loan',
      'list_active_leases', 'run_with_serial_loan',
    ],
  },
  {
    labelKey: 'collaboration.workbench.staticPlugin',
    items: [
      'list_plugin_tools', 'invoke_plugin_tool', 'poll_plugin_job',
      'cancel_plugin_job', 'upload_artifact',
    ],
  },
  {
    labelKey: 'collaboration.workbench.staticResources',
    items: [
      'hypercom://host', 'hypercom://ports', 'hypercom://leases', 'hypercom://plugin-tools',
      'prompt:serial-at-probe', 'prompt:flash-with-loan',
      'prompt:diagnose-serial-log', 'prompt:plugin-firmware-workflow',
    ],
  },
];

const EXIT_CODE_KEYS = [
  'collaboration.workbench.exitCode0',
  'collaboration.workbench.exitCode1',
  'collaboration.workbench.exitCode2',
  'collaboration.workbench.exitCode3',
  'collaboration.workbench.exitCode4',
  'collaboration.workbench.exitCode5',
] as const;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function cliSourceLabelKey(source: string | undefined): string {
  switch (source) {
    case 'bundled': return 'collaboration.env.source.bundled';
    case 'sibling': return 'collaboration.env.source.sibling';
    case 'path': return 'collaboration.env.source.path';
    default: return 'collaboration.env.source.missing';
  }
}

function escapeTomlBasicString(raw: string): string {
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

function buildMcpArgs(localEndpoint: string | undefined, profileId: string): string[] {
  const args: string[] = [];
  const trimmedProfile = profileId.trim();
  const trimmedEndpoint = (localEndpoint ?? '').trim();
  if (trimmedProfile) {
    args.push('--profile', trimmedProfile);
  } else if (trimmedEndpoint && trimmedEndpoint !== 'default') {
    args.push('--host', trimmedEndpoint);
  }
  args.push('mcp');
  return args;
}

function renderMcpConfig(client: McpClientId, command: string, args: string[]): string {
  if (client === 'codex') {
    const escapedCmd = escapeTomlBasicString(command);
    const escapedArgs = args.map((a) => `"${escapeTomlBasicString(a)}"`).join(', ');
    return `[mcp_servers.hypercom]\ncommand = "${escapedCmd}"\nargs = [${escapedArgs}]`;
  }
  return JSON.stringify(
    {
      mcpServers: {
        hypercom: {
          command,
          args,
        },
      },
    },
    null,
    2,
  );
}

function getMcpConfigLocationHint(client: McpClientId): string {
  switch (client) {
    case 'cursor': return '~/.cursor/mcp.json';
    case 'claude': return 'claude_desktop_config.json / .mcp.json';
    case 'codex': return '~/.codex/config.toml';
    case 'antigravity': return '~/.gemini/antigravity/mcp_config.json';
    default: return 'mcp.json';
  }
}

function sanitizeMcpSegment(raw: string): string {
  let out = '';
  let prevUnderscore = false;
  for (const ch of raw) {
    if (/[a-zA-Z0-9_-]/.test(ch)) {
      if (ch === '_') {
        if (!prevUnderscore && out.length > 0) out += '_';
        prevUnderscore = true;
      } else {
        out += ch;
        prevUnderscore = false;
      }
    } else if (!prevUnderscore && out.length > 0) {
      out += '_';
      prevUnderscore = true;
    }
  }
  while (out.endsWith('_')) out = out.slice(0, -1);
  return out || 'tool';
}

function pluginIdSegment(pluginId: string): string {
  const parts = pluginId.split(/[./:]/).filter((s) => s.length > 0);
  const last = parts[parts.length - 1] ?? pluginId;
  return sanitizeMcpSegment(last);
}

function truncateMcpName(raw: string, maxLen: number): string {
  let s = raw.slice(0, maxLen);
  while (s.endsWith('_') && s.length > 1) s = s.slice(0, -1);
  return s || 'plugin'.slice(0, Math.max(1, maxLen));
}

function buildUniqueMcpToolNames(
  tools: PluginToolDescriptorDto[],
): Array<{ descriptor: PluginToolDescriptorDto; mcpName: string }> {
  const used = new Set<string>();
  return tools.map((descriptor) => {
    let prefix = 'plugin_';
    if (descriptor.host && descriptor.host !== 'local') {
      const profile = descriptor.host.startsWith('remote::')
        ? descriptor.host.slice('remote::'.length)
        : descriptor.host;
      prefix = `remote_${sanitizeMcpSegment(profile)}_`;
    }
    const rawBase = `${prefix}${pluginIdSegment(descriptor.pluginId)}_${sanitizeMcpSegment(descriptor.tool)}`;
    const base = truncateMcpName(rawBase, 64);
    if (!used.has(base)) {
      used.add(base);
      return { descriptor, mcpName: base };
    }
    for (let n = 2; ; n += 1) {
      const suffix = `_${n}`;
      const maxPrefix = Math.max(1, 64 - suffix.length);
      const candidate = `${truncateMcpName(rawBase, maxPrefix)}${suffix}`;
      if (!used.has(candidate)) {
        used.add(candidate);
        return { descriptor, mcpName: candidate };
      }
    }
  });
}

function quoteCliArg(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}

function buildCliPrefix(localEndpoint: string | undefined, profileId: string): string {
  const trimmedProfile = profileId.trim();
  if (trimmedProfile) return `hypercomctl --profile ${quoteCliArg(trimmedProfile)} `;
  const trimmedEndpoint = (localEndpoint ?? '').trim();
  if (trimmedEndpoint && trimmedEndpoint !== 'default') {
    return `hypercomctl --host ${quoteCliArg(trimmedEndpoint)} `;
  }
  return 'hypercomctl ';
}

function buildCliSnippets(opts: {
  samplePort: string;
  profileId: string;
  localEndpoint: string | undefined;
}): Array<{ id: string; titleKey: string; command: string }> {
  const prefix = buildCliPrefix(opts.localEndpoint, opts.profileId);
  const portArg = quoteCliArg(opts.samplePort);
  return [
    { id: 'doctor', titleKey: 'collaboration.workbench.cliGroup.doctor', command: `${prefix}doctor` },
    { id: 'ports', titleKey: 'collaboration.workbench.cliGroup.ports', command: `${prefix}ports` },
    {
      id: 'request',
      titleKey: 'collaboration.workbench.cliGroup.request',
      command: `${prefix}request ${portArg} --text "AT" --eol crlf --expect-line "OK"`,
    },
    {
      id: 'tail',
      titleKey: 'collaboration.workbench.cliGroup.tail',
      command: `${prefix}tail ${portArg} --format ndjson`,
    },
    {
      id: 'loan',
      titleKey: 'collaboration.workbench.cliGroup.loan',
      command: `${prefix}loan ${portArg} --reason "flash" -- esptool.py --port {port} write_flash 0x0 firmware.bin`,
    },
    {
      id: 'flow',
      titleKey: 'collaboration.workbench.cliGroup.flow',
      command: `${prefix}flow ${portArg} --pulse-dtr 100`,
    },
    {
      id: 'plugin',
      titleKey: 'collaboration.workbench.cliGroup.plugin',
      command: `${prefix}plugin list && ${prefix}artifact upload ./firmware.bin`,
    },
  ];
}

function buildAiSetupPrompt(opts: {
  client: McpClientId;
  configSnippet: string;
  configLocation: string;
  cliCommand: string;
  installedSkillPaths: string[];
}): string {
  const langFence = opts.client === 'codex' ? 'toml' : 'json';
  const skillSection = opts.installedSkillPaths.length > 0
    ? `Already installed skill files:\n${opts.installedSkillPaths.map((p) => `- ${p}/SKILL.md`).join('\n')}`
    : 'Check `~/.agents/skills/hypercom-serial/SKILL.md` (or `~/.claude/skills/hypercom-serial/SKILL.md` / `~/.codex/skills/hypercom-serial/SKILL.md` / `~/.cursor/skills/hypercom-serial/SKILL.md`), or install the skill from HyperCom -> Settings -> Collaboration.';
  return [
    'Please configure HyperCom MCP & Serial Skill integration in this environment:',
    `1. Add this HyperCom MCP server entry to \`${opts.configLocation}\`:`,
    `\`\`\`${langFence}`,
    opts.configSnippet,
    '```',
    `2. Verify CLI & host connectivity by running \`${opts.cliCommand} doctor\`.`,
    `3. Read the \`hypercom-serial\` skill instructions before interacting with serial ports or flashers. ${skillSection}`,
    '4. Always inspect ports (`list_ports`), use `request_serial` for command+reply, and use `run_with_serial_loan` for external flashers.',
  ].join('\n');
}

function normalizeDialogSinglePath(picked: string | string[] | null): string | null {
  if (typeof picked === 'string') return picked;
  if (Array.isArray(picked) && picked.length > 0) return picked[0];
  return null;
}

interface EnvironmentStatusSectionProps {
  cliEnv: CliMcpEnvironmentDto | null;
  pathBusy: boolean;
  pathFeedback: string | null;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
  onEnsurePath: () => void;
}

const EnvironmentStatusSection: React.FC<EnvironmentStatusSectionProps> = ({
  cliEnv,
  pathBusy,
  pathFeedback,
  copiedKey,
  onCopy,
  onEnsurePath,
}) => {
  const { t } = useTranslation();
  const cliPath = cliEnv?.cliPath ?? '';
  const sourceKey = cliSourceLabelKey(cliEnv?.cliSource);
  const versionText = cliEnv
    ? cliEnv.cliVersion && cliEnv.cliVersion !== cliEnv.appVersion
      ? `CLI v${cliEnv.cliVersion} / App v${cliEnv.appVersion}`
      : `v${cliEnv.cliVersion ?? cliEnv.appVersion}`
    : '—';

  return (
    <div className="collab-subblock">
      <div className="collab-subblock-header">
        <span className="collab-subblock-title">
          <Terminal size={13} aria-hidden="true" />
          {t('collaboration.env.title')}
        </span>
        {cliEnv && (
          <span className={`collab-status-pill ${cliEnv.inUserPath ? 'is-live' : 'is-off'}`}>
            {cliEnv.inUserPath ? t('collaboration.env.inPath') : t('collaboration.env.notInPath')}
          </span>
        )}
      </div>

      <div className="collab-meta-grid">
        <div className="collab-meta-item">
          <span className="collab-meta-label">{t('collaboration.env.source')}</span>
          <div className="collab-inline-badges">
            <span className={`collab-badge ${cliEnv?.cliAvailable ? 'is-ok' : 'is-warn'}`}>
              {t(sourceKey)}
            </span>
            {cliEnv && (
              <span className="collab-meta-count">{`${cliEnv.platform}/${cliEnv.arch}`}</span>
            )}
          </div>
        </div>
        <div className="collab-meta-item">
          <span className="collab-meta-label">{t('collaboration.env.version')}</span>
          <span className="collab-meta-value">{versionText}</span>
        </div>
        <div className="collab-meta-item collab-meta-item-wide">
          <span className="collab-meta-label">{t('collaboration.env.cliPath')}</span>
          {cliPath ? (
            <div className="collab-copy-inline">
              <code className="collab-code collab-code-wrap">{cliPath}</code>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onCopy('cli-path', cliPath)}
              >
                {copiedKey === 'cli-path' ? <Check size={12} /> : <Copy size={12} />}
                {copiedKey === 'cli-path' ? t('collaboration.copied') : t('collaboration.copy')}
              </button>
              {cliEnv?.cliAvailable && !cliEnv.inUserPath && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={pathBusy}
                  onClick={onEnsurePath}
                >
                  {pathBusy ? t('collaboration.env.addingToPath') : t('collaboration.env.addToPath')}
                </button>
              )}
            </div>
          ) : (
            <span className="collab-empty-hint">{t('collaboration.env.cliMissing')}</span>
          )}
        </div>
      </div>
      {pathFeedback && <p className="collab-empty-hint">{pathFeedback}</p>}
    </div>
  );
};

interface AgentKitAndSkillsSectionProps {
  cliEnv: CliMcpEnvironmentDto | null;
  profiles: RemoteProfileSummaryDto[];
  includeBinary: boolean;
  includeSnapshot: boolean;
  targetProfileId: string;
  kitBusy: boolean;
  skillBusyTarget: string | null;
  lastKitResult: ExportAgentKitResultDto | null;
  lastSkillResult: InstallAgentSkillResultDto | null;
  copiedKey: string | null;
  onIncludeBinaryChange: (checked: boolean) => void;
  onIncludeSnapshotChange: (checked: boolean) => void;
  onTargetProfileChange: (profileId: string) => void;
  onExportZip: () => void;
  onExportDir: () => void;
  onInstallSkillTarget: (targetDir: string) => void;
  onInstallSkillCustom: () => void;
  onCopyPrompt: () => void;
  onOpenGuide: () => void;
}

const AgentKitAndSkillsSection: React.FC<AgentKitAndSkillsSectionProps> = ({
  cliEnv,
  profiles,
  includeBinary,
  includeSnapshot,
  targetProfileId,
  kitBusy,
  skillBusyTarget,
  lastKitResult,
  lastSkillResult,
  copiedKey,
  onIncludeBinaryChange,
  onIncludeSnapshotChange,
  onTargetProfileChange,
  onExportZip,
  onExportDir,
  onInstallSkillTarget,
  onInstallSkillCustom,
  onCopyPrompt,
  onOpenGuide,
}) => {
  const { t } = useTranslation();

  return (
    <div className="collab-subblock">
      <div className="collab-subblock-header">
        <span className="collab-subblock-title">
          <Archive size={13} aria-hidden="true" />
          {t('collaboration.kit.title')}
        </span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={onOpenGuide}
        >
          <BookOpen size={12} aria-hidden="true" />
          {t('collaboration.kit.openGuide')}
        </button>
      </div>

      <div className="collab-kit-options">
        <label className="checkbox-wrapper collab-kit-check">
          <input
            type="checkbox"
            checked={includeBinary}
            onChange={(e) => onIncludeBinaryChange(e.target.checked)}
          />
          {t('collaboration.kit.includeBinary')}
        </label>
        <label className="checkbox-wrapper collab-kit-check">
          <input
            type="checkbox"
            checked={includeSnapshot}
            onChange={(e) => onIncludeSnapshotChange(e.target.checked)}
          />
          {t('collaboration.kit.includeSnapshot')}
        </label>
        <label className="collab-kit-target">
          <span>{t('collaboration.kit.targetLabel')}</span>
          <select
            className="select"
            aria-label={t('collaboration.kit.targetLabel')}
            value={targetProfileId}
            onChange={(e) => onTargetProfileChange(e.target.value)}
          >
            <option value="">{t('collaboration.kit.targetLocal')}</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {`${p.label} (${p.id})`}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="collab-action-row">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={kitBusy}
          onClick={onExportZip}
        >
          <Archive size={12} aria-hidden="true" />
          {t('collaboration.kit.exportZip')}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={kitBusy}
          onClick={onExportDir}
        >
          <FolderDown size={12} aria-hidden="true" />
          {t('collaboration.kit.exportDir')}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          onClick={onCopyPrompt}
        >
          {copiedKey === 'ai-prompt' ? <Check size={12} /> : <Sparkles size={12} aria-hidden="true" />}
          {copiedKey === 'ai-prompt' ? t('collaboration.copied') : t('collaboration.kit.copyPrompt')}
        </button>
      </div>

      {lastKitResult && (
        <p className="collab-empty-hint">
          {t('collaboration.kit.exportedMeta', {
            count: lastKitResult.fileCount,
            size: formatBytes(lastKitResult.totalBytes),
            path: lastKitResult.outputPath,
          })}
        </p>
      )}

      <div className="collab-skill-block">
        <div className="collab-subblock-header">
          <span className="collab-meta-label">{t('collaboration.skill.title')}</span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={skillBusyTarget !== null}
            onClick={onInstallSkillCustom}
          >
            <FolderPlus size={12} aria-hidden="true" />
            {t('collaboration.skill.installCustom')}
          </button>
        </div>

        {cliEnv && cliEnv.skillTargets.length > 0 && (
          <div className="collab-skill-grid">
            {cliEnv.skillTargets.map((target) => {
              const busy = skillBusyTarget === target.path;
              return (
                <div key={target.id} className="collab-skill-card" title={target.path}>
                  <div className="collab-skill-info">
                    <div className="collab-skill-title-row">
                      <code className="collab-code">{target.label}</code>
                      {target.detected && (
                        <span className="collab-badge">{t('collaboration.skill.detected')}</span>
                      )}
                      {target.installed && (
                        <span className="collab-badge is-ok">{t('collaboration.skill.installed')}</span>
                      )}
                    </div>
                    <span className="collab-skill-path">{target.path}</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={skillBusyTarget !== null}
                    onClick={() => onInstallSkillTarget(target.path)}
                  >
                    {busy ? '…' : target.installed ? t('collaboration.skill.update') : t('collaboration.skill.install')}
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {lastSkillResult && (
          <p className="collab-empty-hint">
            {t('collaboration.skill.installedMeta', {
              count: lastSkillResult.fileCount,
              path: lastSkillResult.installedDir,
            })}
          </p>
        )}
      </div>
    </div>
  );
};

interface QuickstartWorkbenchSectionProps {
  workbenchTab: WorkbenchTab;
  mcpClient: McpClientId;
  useAbsPath: boolean;
  mcpConfigText: string;
  mcpConfigLocation: string;
  cliAvailable: boolean;
  hasCliPath: boolean;
  cliSnippets: Array<{ id: string; titleKey: string; command: string }>;
  samplePort: string;
  targetLabel: string;
  exposedTools: PluginToolDescriptorDto[];
  copiedKey: string | null;
  onTabChange: (tab: WorkbenchTab) => void;
  onMcpClientChange: (client: McpClientId) => void;
  onUseAbsPathChange: (checked: boolean) => void;
  onCopy: (key: string, text: string) => void;
}

const QuickstartWorkbenchSection: React.FC<QuickstartWorkbenchSectionProps> = ({
  workbenchTab,
  mcpClient,
  useAbsPath,
  mcpConfigText,
  mcpConfigLocation,
  cliAvailable,
  hasCliPath,
  cliSnippets,
  samplePort,
  targetLabel,
  exposedTools,
  copiedKey,
  onTabChange,
  onMcpClientChange,
  onUseAbsPathChange,
  onCopy,
}) => {
  const { t } = useTranslation();

  const workbenchOptions: Array<{ value: WorkbenchTab; label: string }> = [
    { value: 'mcp', label: t('collaboration.workbench.tab.mcp') },
    { value: 'cli', label: t('collaboration.workbench.tab.cli') },
    { value: 'tools', label: t('collaboration.workbench.tab.tools') },
  ];

  const clientOptions: Array<{ value: McpClientId; label: string }> = [
    { value: 'generic', label: t('collaboration.workbench.client.generic') },
    { value: 'cursor', label: t('collaboration.workbench.client.cursor') },
    { value: 'claude', label: t('collaboration.workbench.client.claude') },
    { value: 'codex', label: t('collaboration.workbench.client.codex') },
    { value: 'antigravity', label: t('collaboration.workbench.client.antigravity') },
  ];

  const mappedTools = useMemo(() => buildUniqueMcpToolNames(exposedTools), [exposedTools]);

  return (
    <div className="collab-subblock">
      <div className="collab-subblock-header">
        <span className="collab-subblock-title">
          <Wrench size={13} aria-hidden="true" />
          {t('collaboration.workbench.title')}
        </span>
        <SegmentedControl<WorkbenchTab>
          aria-label={t('collaboration.workbench.title')}
          value={workbenchTab}
          options={workbenchOptions}
          onChange={onTabChange}
        />
      </div>

      {workbenchTab === 'mcp' && (
        <div className="collab-workbench-panel">
          <div className="collab-workbench-controls">
            <div className="collab-field collab-field-auto">
              <span>{t('collaboration.workbench.clientLabel')}</span>
              <SegmentedControl<McpClientId>
                aria-label={t('collaboration.workbench.clientLabel')}
                value={mcpClient}
                options={clientOptions}
                onChange={onMcpClientChange}
              />
            </div>
            <label className="checkbox-wrapper collab-kit-check">
              <input
                type="checkbox"
                disabled={!cliAvailable || !hasCliPath}
                checked={useAbsPath && cliAvailable && hasCliPath}
                onChange={(e) => onUseAbsPathChange(e.target.checked)}
              />
              {t('collaboration.workbench.useAbsPath')}
            </label>
          </div>

          <div className="collab-snippet-block">
            <div className="collab-snippet-header">
              <span>
                {t('collaboration.workbench.configLocationHint', { path: mcpConfigLocation })}
              </span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onCopy('mcp-config', mcpConfigText)}
              >
                {copiedKey === 'mcp-config' ? <Check size={12} /> : <Copy size={12} />}
                {copiedKey === 'mcp-config' ? t('collaboration.copied') : t('collaboration.copy')}
              </button>
            </div>
            <pre className="collab-pre">{mcpConfigText}</pre>
          </div>
        </div>
      )}

      {workbenchTab === 'cli' && (
        <div className="collab-workbench-panel">
          <p className="collab-empty-hint">
            {t('collaboration.workbench.cliTargetHint', { target: targetLabel, port: samplePort })}
          </p>
          <div className="collab-snippets-compact">
            {cliSnippets.map((item) => {
              const copyKey = `cli-${item.id}`;
              return (
                <div key={item.id} className="collab-snippet-block">
                  <div className="collab-snippet-header">
                    <span>{t(item.titleKey)}</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => onCopy(copyKey, item.command)}
                    >
                      {copiedKey === copyKey ? <Check size={12} /> : <Copy size={12} />}
                      {copiedKey === copyKey ? t('collaboration.copied') : t('collaboration.copy')}
                    </button>
                  </div>
                  <pre className="collab-pre">{item.command}</pre>
                </div>
              );
            })}
          </div>
          <div className="collab-exit-legend">
            <span className="collab-meta-label">{t('collaboration.workbench.exitCodesTitle')}</span>
            <div className="collab-inline-badges">
              {EXIT_CODE_KEYS.map((key) => (
                <span key={key} className="collab-badge">{t(key)}</span>
              ))}
            </div>
          </div>
        </div>
      )}

      {workbenchTab === 'tools' && (
        <div className="collab-workbench-panel">
          <div className="collab-tools-section">
            <span className="collab-meta-label">{t('collaboration.workbench.staticToolsTitle')}</span>
            <div className="collab-static-groups">
              {STATIC_MCP_GROUPS.map((group) => (
                <div key={group.labelKey} className="collab-static-group">
                  <span className="collab-static-group-title">{t(group.labelKey)}</span>
                  <div className="collab-inline-badges">
                    {group.items.map((name) => (
                      <code key={name} className="collab-tool-chip">{name}</code>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="collab-tools-section">
            <span className="collab-meta-label">
              {t('collaboration.workbench.dynamicToolsTitle', { count: mappedTools.length })}
            </span>
            {mappedTools.length > 0 ? (
              <div className="collab-list">
                {mappedTools.map(({ descriptor, mcpName }) => (
                  <div key={`${descriptor.host}:${descriptor.pluginId}:${descriptor.tool}`} className="collab-list-row">
                    <div className="collab-list-main">
                      <div className="collab-list-title">
                        <code className="collab-code">{mcpName}</code>
                        <span className="collab-badge">{descriptor.host || 'local'}</span>
                        <span className="collab-badge">{descriptor.access}</span>
                        <span className="collab-badge">{descriptor.mode}</span>
                        {descriptor.acceptsArtifacts && (
                          <span className="collab-badge is-ok">
                            {t('collaboration.workbench.acceptsArtifacts')}
                          </span>
                        )}
                      </div>
                      <div className="collab-list-meta">
                        <span>{descriptor.pluginName}</span>
                        <span>·</span>
                        <code>{descriptor.pluginId}</code>
                        {descriptor.description && (
                          <>
                            <span>·</span>
                            <span>{descriptor.description}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="collab-empty-hint">{t('collaboration.workbench.dynamicToolsEmpty')}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

function formatExpiry(expiresAtMs: number | undefined, neverLabel: string, expiredLabel: string): string {
  if (!expiresAtMs) return neverLabel;
  const remainingSec = Math.round((expiresAtMs - Date.now()) / 1000);
  if (remainingSec <= 0) return expiredLabel;
  if (remainingSec < 60) return `${remainingSec}s`;
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}m ${secs}s`;
}

function suggestProfileId(preview: InvitePreviewDto): string {
  const base = (preview.label || preview.serverId || 'remote-host')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return base || 'remote-host';
}

const CollaborationSettings: React.FC = () => {
  const { t } = useTranslation();
  const ports = useAppStore((s) => s.ports);
  const localPorts = useMemo(() => ports.filter((p) => !isRemotePort(p)), [ports]);

  const [status, setStatus] = useState<CollaborationStatusDto | null>(null);
  const [clients, setClients] = useState<RemoteClientDto[]>([]);
  const [profiles, setProfiles] = useState<RemoteProfileSummaryDto[]>([]);
  const [cliEnv, setCliEnv] = useState<CliMcpEnvironmentDto | null>(null);
  const [exposedTools, setExposedTools] = useState<PluginToolDescriptorDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Card 1: leases, CLI/PATH, Agent Kit, Skills, Workbench
  const [reclaimingPort, setReclaimingPort] = useState<string | null>(null);
  const [pathBusy, setPathBusy] = useState(false);
  const [pathFeedback, setPathFeedback] = useState<string | null>(null);
  const [includeBinary, setIncludeBinary] = useState(true);
  const [includeSnapshot, setIncludeSnapshot] = useState(true);
  const [targetProfileId, setTargetProfileId] = useState('');
  const [kitBusy, setKitBusy] = useState(false);
  const [skillBusyTarget, setSkillBusyTarget] = useState<string | null>(null);
  const [lastKitResult, setLastKitResult] = useState<ExportAgentKitResultDto | null>(null);
  const [lastSkillResult, setLastSkillResult] = useState<InstallAgentSkillResultDto | null>(null);
  const [workbenchTab, setWorkbenchTab] = useState<WorkbenchTab>('mcp');
  const [mcpClient, setMcpClient] = useState<McpClientId>('cursor');
  const [useAbsPath, setUseAbsPath] = useState(false);

  // Card 2: remote host server + invite generator
  const [listenAddr, setListenAddr] = useState('127.0.0.1:7372');
  const [listenAddrTouched, setListenAddrTouched] = useState(false);
  const [advertiseAddr, setAdvertiseAddr] = useState('');
  const [hostActionBusy, setHostActionBusy] = useState(false);
  const [inviteLabel, setInviteLabel] = useState('');
  const [invitePorts, setInvitePorts] = useState<string[]>([]);
  const [inviteRole, setInviteRole] = useState<RemoteRole>('observe');
  const [inviteAllowLoan, setInviteAllowLoan] = useState(false);
  const [inviteDevicePlugins, setInviteDevicePlugins] = useState(false);
  const [devicePluginsTouched, setDevicePluginsTouched] = useState(false);
  const [inviteTtlSecs, setInviteTtlSecs] = useState(300);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [generatedInvite, setGeneratedInvite] = useState<RemoteInviteDto | null>(null);
  const [clientDecision, setClientDecision] = useState<{ target: RemoteClientDto; kind: 'revoke' | 'forget' } | null>(null);
  const [clientActionBusy, setClientActionBusy] = useState(false);

  // Card 3: pair remote host + saved profiles
  const [inviteInput, setInviteInput] = useState('');
  const [preview, setPreview] = useState<InvitePreviewDto | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);
  const [profileId, setProfileId] = useState('');
  const [labelOverride, setLabelOverride] = useState('');
  const [pairBusy, setPairBusy] = useState(false);
  const [profileBusyId, setProfileBusyId] = useState<string | null>(null);
  const [confirmRemoveProfile, setConfirmRemoveProfile] = useState<RemoteProfileSummaryDto | null>(null);

  const latestLoad = useRef(0);
  const loadAll = useCallback(async () => {
    const request = ++latestLoad.current;
    setLoading(true);
    try {
      const envPromise = typeof controlService.getCliMcpEnvironment === 'function'
        ? controlService.getCliMcpEnvironment()
        : Promise.resolve(null);
      const toolsPromise = typeof controlService.listExposedPluginTools === 'function'
        ? controlService.listExposedPluginTools()
        : Promise.resolve([] as PluginToolDescriptorDto[]);

      const [collabRes, clientsRes, profilesRes, envRes, toolsRes] = await Promise.allSettled([
        controlService.getCollaborationStatus(),
        controlService.remoteHostListClients(),
        controlService.remoteClientListProfiles(),
        envPromise,
        toolsPromise,
      ]);
      if (request !== latestLoad.current) return;
      if (collabRes.status === 'fulfilled') {
        const collab = collabRes.value ?? null;
        setStatus(collab);
        if (collab?.remote.enabled && collab.remote.endpoint && !listenAddrTouched) {
          setListenAddr(collab.remote.endpoint);
        }
      } else {
        notifyError(collabRes.reason);
      }
      if (clientsRes.status === 'fulfilled') {
        setClients(Array.isArray(clientsRes.value) ? clientsRes.value : []);
      } else {
        notifyError(clientsRes.reason);
      }
      if (profilesRes.status === 'fulfilled') {
        const nextProfiles = Array.isArray(profilesRes.value) ? profilesRes.value : [];
        setProfiles(nextProfiles);
        setTargetProfileId((cur) => (cur && !nextProfiles.some((p) => p.id === cur) ? '' : cur));
      } else {
        notifyError(profilesRes.reason);
      }
      if (envRes.status === 'fulfilled') {
        setCliEnv(envRes.value ?? null);
      } else {
        notifyError(envRes.reason);
      }
      if (toolsRes.status === 'fulfilled') {
        setExposedTools(Array.isArray(toolsRes.value) ? toolsRes.value : []);
      } else {
        notifyError(toolsRes.reason);
      }
    } finally {
      if (request === latestLoad.current) setLoading(false);
    }
  }, [listenAddrTouched]);

  useEffect(() => {
    let cancelled = false;
    void loadAll();
    let unlistenHosts: (() => void) | undefined;
    let unlistenLoan: (() => void) | undefined;
    if (typeof eventService?.onRemoteHostsChanged === 'function') {
      void eventService.onRemoteHostsChanged(() => {
        if (!cancelled) void loadAll();
      }).then((fn) => {
        if (cancelled) fn();
        else unlistenHosts = fn;
      }).catch(() => {});
    }
    if (typeof eventService?.onSerialToolLoan === 'function') {
      void eventService.onSerialToolLoan(() => {
        if (!cancelled) void loadAll();
      }).then((fn) => {
        if (cancelled) fn();
        else unlistenLoan = fn;
      }).catch(() => {});
    }
    return () => {
      cancelled = true;
      unlistenHosts?.();
      unlistenLoan?.();
    };
  }, [loadAll]);

  const copyText = async (key: string, text: string) => {
    try {
      await writeClipboardText(text);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1500);
    } catch (err) {
      notifyError(err);
    }
  };

  const handleEnsurePath = async () => {
    if (pathBusy) return;
    setPathBusy(true);
    try {
      const res = await controlService.ensureCliInUserPath();
      setPathFeedback(res.message || null);
      if (res.inUserPath) {
        notifySuccess('collaboration.env.pathAddedToast');
      } else {
        notifyInfo('collaboration.env.pathSymlinkToast');
      }
      await loadAll();
    } catch (err) {
      notifyError(err);
    } finally {
      setPathBusy(false);
    }
  };

  const handleExportKit = async (format: 'zip' | 'directory') => {
    if (kitBusy) return;
    setKitBusy(true);
    try {
      const destinationPath = format === 'zip'
        ? await save({
          defaultPath: `hypercom-agent-kit-v${cliEnv?.appVersion || '1.0.0'}.zip`,
          filters: [{ name: 'ZIP', extensions: ['zip'] }],
        })
        : normalizeDialogSinglePath(await open({ directory: true, multiple: false }));
      if (!destinationPath) return;

      const result = await controlService.exportAgentKit({
        destinationPath,
        format,
        includeBinary,
        includeSnapshot,
        mcpCommandMode: 'auto',
        profileId: targetProfileId || null,
      });
      setLastKitResult(result);
      notifySuccess('collaboration.kit.exportedToast');
    } catch (err) {
      notifyError(err);
    } finally {
      setKitBusy(false);
    }
  };

  const handleInstallSkill = async (targetDir: string) => {
    if (skillBusyTarget !== null) return;
    setSkillBusyTarget(targetDir);
    try {
      const result = await controlService.installAgentSkill({
        targetDir,
        includeSnapshot,
      });
      setLastSkillResult(result);
      notifySuccess('collaboration.skill.installedToast');
      await loadAll();
    } catch (err) {
      notifyError(err);
    } finally {
      setSkillBusyTarget(null);
    }
  };

  const handleInstallSkillCustom = async () => {
    if (skillBusyTarget !== null) return;
    try {
      const picked = normalizeDialogSinglePath(await open({ directory: true, multiple: false }));
      if (!picked) return;
      await handleInstallSkill(picked);
    } catch (err) {
      notifyError(err);
    }
  };

  const handleReclaimLease = async (portId: string) => {
    setReclaimingPort(portId);
    try {
      const res = await controlService.reclaimPortLoan(portId);
      if (res.error) notifyError(res.error);
      else notifySuccess('collaboration.loan.reclaimed');
      await loadAll();
    } catch (err) {
      notifyError(err);
    } finally {
      setReclaimingPort((cur) => (cur === portId ? null : cur));
    }
  };

  const handleToggleHost = async () => {
    if (hostActionBusy) return;
    setHostActionBusy(true);
    try {
      if (status?.remote.enabled) {
        await controlService.remoteHostStop();
        notifySuccess('collaboration.host.stoppedToast');
      } else {
        await controlService.remoteHostStart({
          listen: listenAddr.trim() || '127.0.0.1:7372',
          advertise: advertiseAddr.trim() || undefined,
        });
        notifySuccess('collaboration.host.startedToast');
      }
      await loadAll();
    } catch (err) {
      notifyError(err);
    } finally {
      setHostActionBusy(false);
    }
  };

  const toggleInvitePort = (portId: string) => {
    setInvitePorts((prev) =>
      prev.includes(portId) ? prev.filter((p) => p !== portId) : [...prev, portId],
    );
  };

  const handleGenerateInvite = async () => {
    if (inviteBusy) return;
    setInviteBusy(true);
    try {
      const invite = await controlService.remoteHostCreateInvite({
        label: inviteLabel.trim() || 'remote-client',
        ports: invitePorts,
        role: inviteRole,
        allowLoan: inviteRole === 'control' && inviteAllowLoan,
        devicePlugins: inviteDevicePlugins,
        ttlSecs: inviteTtlSecs,
      });
      setGeneratedInvite(invite);
      notifySuccess('collaboration.invite.generatedToast');
    } catch (err) {
      notifyError(err);
    } finally {
      setInviteBusy(false);
    }
  };

  const handleClientDecision = async () => {
    const decision = clientDecision;
    if (!decision || clientActionBusy) return;
    setClientDecision(null);
    setClientActionBusy(true);
    try {
      if (decision.kind === 'forget') {
        await controlService.remoteHostForgetClient(decision.target.clientId);
        notifySuccess('collaboration.clients.removedToast');
      } else {
        await controlService.remoteHostRevokeClient(decision.target.clientId);
        notifySuccess('collaboration.clients.revokedToast');
      }
      await loadAll();
    } catch (err) {
      notifyError(err);
    } finally {
      setClientActionBusy(false);
    }
  };

  const handleInspectInvite = async () => {
    if (!inviteInput.trim() || inspectBusy) return;
    setInspectBusy(true);
    try {
      const inspected = await controlService.remoteClientInspectInvite(inviteInput.trim());
      setPreview(inspected);
      if (!profileId.trim()) {
        setProfileId(suggestProfileId(inspected));
      }
      if (!labelOverride.trim() && inspected.label) {
        setLabelOverride(inspected.label);
      }
    } catch (err) {
      setPreview(null);
      notifyError(err);
    } finally {
      setInspectBusy(false);
    }
  };

  const handlePairAndConnect = async () => {
    if (!inviteInput.trim() || !profileId.trim() || pairBusy) return;
    setPairBusy(true);
    let paired = false;
    try {
      const summary = await controlService.remoteClientPair({
        profileId: profileId.trim(),
        labelOverride: labelOverride.trim() || undefined,
        inviteJson: inviteInput.trim(),
      });
      paired = true;
      await controlService.remoteClientConnect(summary.id);
      notifySuccess('collaboration.client.pairedToast');
      await loadAll();
    } catch (err) {
      notifyError(err);
      await loadAll();
    } finally {
      if (paired) {
        // Single-use invite is already consumed; clear the form even if initial connect failed.
        setInviteInput('');
        setPreview(null);
        setProfileId('');
        setLabelOverride('');
      }
      setPairBusy(false);
    }
  };

  const handleProfileConnectToggle = async (profile: RemoteProfileSummaryDto) => {
    if (profileBusyId === profile.id) return;
    setProfileBusyId(profile.id);
    try {
      if (profile.status === 'connected' || profile.status === 'connecting') {
        await controlService.remoteClientDisconnect(profile.id);
      } else {
        await controlService.remoteClientConnect(profile.id);
      }
      await loadAll();
    } catch (err) {
      notifyError(err);
      await loadAll();
    } finally {
      setProfileBusyId((cur) => (cur === profile.id ? null : cur));
    }
  };

  const handleRemoveProfile = async () => {
    const target = confirmRemoveProfile;
    setConfirmRemoveProfile(null);
    if (!target) return;
    setProfileBusyId(target.id);
    try {
      await controlService.remoteClientRemoveProfile(target.id);
      notifySuccess('collaboration.client.removedToast');
      await loadAll();
    } catch (err) {
      notifyError(err);
    } finally {
      setProfileBusyId((cur) => (cur === target.id ? null : cur));
    }
  };

  const roleOptions: Array<{ value: RemoteRole; label: string }> = [
    { value: 'observe', label: t('collaboration.role.observe') },
    { value: 'write', label: t('collaboration.role.write') },
    { value: 'control', label: t('collaboration.role.control') },
  ];

  const localEndpoint = cliEnv?.localEndpoint ?? status?.localEndpoint;
  const mcpCommand = useMemo(() => {
    if (useAbsPath && cliEnv?.cliAvailable && cliEnv.cliPath) {
      return cliEnv.cliPath;
    }
    return 'hypercomctl';
  }, [cliEnv, useAbsPath]);
  const mcpArgs = useMemo(
    () => buildMcpArgs(localEndpoint, targetProfileId),
    [localEndpoint, targetProfileId],
  );
  const mcpConfigText = useMemo(
    () => renderMcpConfig(mcpClient, mcpCommand, mcpArgs),
    [mcpClient, mcpCommand, mcpArgs],
  );
  const mcpConfigLocation = getMcpConfigLocationHint(mcpClient);

  const selectedProfile = useMemo(
    () => profiles.find((p) => p.id === targetProfileId) ?? null,
    [profiles, targetProfileId],
  );
  const samplePort = useMemo(() => {
    if (targetProfileId) {
      const remotePrefix = `remote::${targetProfileId}::`;
      const matched = ports.find((p) => p.id.startsWith(remotePrefix));
      return matched ? matched.id : `${remotePrefix}COM9`;
    }
    return localPorts[0]?.id || 'COM9';
  }, [localPorts, ports, targetProfileId]);

  const cliSnippets = useMemo(
    () => buildCliSnippets({ samplePort, profileId: targetProfileId, localEndpoint }),
    [localEndpoint, samplePort, targetProfileId],
  );

  const installedSkillPaths = useMemo(
    () => (cliEnv?.skillTargets ?? []).filter((item) => item.installed).map((item) => item.path),
    [cliEnv],
  );

  const aiSetupPrompt = useMemo(
    () => buildAiSetupPrompt({
      client: mcpClient,
      configSnippet: mcpConfigText,
      configLocation: mcpConfigLocation,
      cliCommand: buildCliPrefix(localEndpoint, targetProfileId).trim(),
      installedSkillPaths,
    }),
    [installedSkillPaths, localEndpoint, mcpClient, mcpConfigLocation, mcpConfigText, targetProfileId],
  );

  const inviteJsonText = generatedInvite ? JSON.stringify(generatedInvite, null, 2) : '';

  return (
    <div className="config-page collaboration-settings">
      <div className="config-page-top-bar">
        <p className="config-page-summary">{t('collaboration.summary')}</p>
        <button
          type="button"
          className="btn btn-sm"
          disabled={loading}
          onClick={() => { void loadAll(); }}
        >
          <RefreshCw size={13} className={loading ? 'spin-icon' : undefined} aria-hidden="true" />
          {t('collaboration.refresh')}
        </button>
      </div>

      {/* Card 1: Local CLI & Agent Collaboration */}
      <section className="collab-card">
        <div className="collab-card-header">
          <div className="collab-card-title-row">
            <Radio size={15} className="collab-card-icon" aria-hidden="true" />
            <h3>{t('collaboration.local.title')}</h3>
          </div>
          <span className={`collab-status-pill ${status?.localRunning ? 'is-live' : 'is-off'}`}>
            {status?.localRunning ? t('collaboration.status.running') : t('collaboration.status.stopped')}
          </span>
        </div>

        <div className="collab-meta-grid">
          <div className="collab-meta-item">
            <span className="collab-meta-label">{t('collaboration.local.endpoint')}</span>
            <code className="collab-code">{status?.localEndpoint || '—'}</code>
          </div>
          <div className="collab-meta-item">
            <span className="collab-meta-label">{t('collaboration.local.clients')}</span>
            <span className="collab-meta-value">{status?.localClients ?? 0}</span>
          </div>
        </div>

        <EnvironmentStatusSection
          cliEnv={cliEnv}
          pathBusy={pathBusy}
          pathFeedback={pathFeedback}
          copiedKey={copiedKey}
          onCopy={(key, text) => { void copyText(key, text); }}
          onEnsurePath={() => { void handleEnsurePath(); }}
        />

        <AgentKitAndSkillsSection
          cliEnv={cliEnv}
          profiles={profiles}
          includeBinary={includeBinary}
          includeSnapshot={includeSnapshot}
          targetProfileId={targetProfileId}
          kitBusy={kitBusy}
          skillBusyTarget={skillBusyTarget}
          lastKitResult={lastKitResult}
          lastSkillResult={lastSkillResult}
          copiedKey={copiedKey}
          onIncludeBinaryChange={setIncludeBinary}
          onIncludeSnapshotChange={setIncludeSnapshot}
          onTargetProfileChange={setTargetProfileId}
          onExportZip={() => { void handleExportKit('zip'); }}
          onExportDir={() => { void handleExportKit('directory'); }}
          onInstallSkillTarget={(dir) => { void handleInstallSkill(dir); }}
          onInstallSkillCustom={() => { void handleInstallSkillCustom(); }}
          onCopyPrompt={() => { void copyText('ai-prompt', aiSetupPrompt); }}
          onOpenGuide={() => { void openHelpCenter({ articleId: 'collaboration' }); }}
        />

        <QuickstartWorkbenchSection
          workbenchTab={workbenchTab}
          mcpClient={mcpClient}
          useAbsPath={useAbsPath}
          mcpConfigText={mcpConfigText}
          mcpConfigLocation={mcpConfigLocation}
          cliAvailable={Boolean(cliEnv?.cliAvailable)}
          hasCliPath={Boolean(cliEnv?.cliPath)}
          cliSnippets={cliSnippets}
          samplePort={samplePort}
          targetLabel={selectedProfile ? `${selectedProfile.label} (${selectedProfile.id})` : t('collaboration.kit.targetLocal')}
          exposedTools={exposedTools}
          copiedKey={copiedKey}
          onTabChange={setWorkbenchTab}
          onMcpClientChange={setMcpClient}
          onUseAbsPathChange={setUseAbsPath}
          onCopy={(key, text) => { void copyText(key, text); }}
        />

        <div className="collab-subblock">
          <div className="collab-subblock-header">
            <span className="collab-subblock-title">
              <Lock size={13} aria-hidden="true" />
              {t('collaboration.leases.title')}
            </span>
          </div>
          {status && status.activeLoans.length > 0 ? (
            <div className="collab-table-wrap">
              <table className="collab-table">
                <thead>
                  <tr>
                    <th>{t('collaboration.leases.port')}</th>
                    <th>{t('collaboration.leases.holder')}</th>
                    <th>{t('collaboration.leases.reason')}</th>
                    <th>{t('collaboration.leases.expires')}</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {status.activeLoans.map((loan) => (
                    <tr key={loan.leaseId}>
                      <td><code>{loan.portId}</code></td>
                      <td>{loan.holder}</td>
                      <td>{loan.reason || '—'}</td>
                      <td>{formatExpiry(loan.expiresAtMs, t('collaboration.leases.never'), t('collaboration.leases.expired'))}</td>
                      <td className="collab-table-action">
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={reclaimingPort === loan.portId}
                          onClick={() => { void handleReclaimLease(loan.portId); }}
                        >
                          <RotateCcw size={12} aria-hidden="true" />
                          {t('collaboration.leases.reclaim')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="collab-empty-hint">{t('collaboration.leases.empty')}</p>
          )}
        </div>
      </section>

      {/* Card 2: Remote Host Server (Lab side) */}
      <section className="collab-card">
        <div className="collab-card-header">
          <div className="collab-card-title-row">
            <KeyRound size={15} className="collab-card-icon" aria-hidden="true" />
            <h3>{t('collaboration.host.title')}</h3>
          </div>
          <span className={`collab-status-pill ${status?.remote.enabled ? 'is-live' : 'is-off'}`}>
            {status?.remote.enabled ? t('collaboration.status.running') : t('collaboration.status.stopped')}
          </span>
        </div>

        <div className="collab-form-grid">
          <label className="collab-field">
            <span>{t('collaboration.host.listenLabel')}</span>
            <input
              type="text"
              className="input"
              value={listenAddr}
              disabled={Boolean(status?.remote.enabled)}
              placeholder="127.0.0.1:7372 (LAN: 0.0.0.0:7372)"
              onChange={(e) => {
                setListenAddrTouched(true);
                setListenAddr(e.target.value);
              }}
            />
          </label>
          <label className="collab-field">
            <span>{t('collaboration.host.advertiseLabel')}</span>
            <input
              type="text"
              className="input"
              value={advertiseAddr}
              disabled={Boolean(status?.remote.enabled)}
              placeholder={t('collaboration.host.advertisePlaceholder')}
              onChange={(e) => setAdvertiseAddr(e.target.value)}
            />
          </label>
          <div className="collab-field-action">
            <button
              type="button"
              className={`btn btn-sm ${status?.remote.enabled ? 'btn-danger' : 'btn-primary'}`}
              disabled={hostActionBusy}
              onClick={() => { void handleToggleHost(); }}
            >
              {status?.remote.enabled ? <Square size={12} /> : <Play size={12} />}
              {status?.remote.enabled ? t('collaboration.host.stop') : t('collaboration.host.start')}
            </button>
          </div>
        </div>

        {status?.remote.enabled && (
          <div className="collab-meta-grid collab-host-live-meta">
            <div className="collab-meta-item">
              <span className="collab-meta-label">{t('collaboration.host.endpoint')}</span>
              <code className="collab-code">{status.remote.endpoint}</code>
            </div>
            <div className="collab-meta-item">
              <span className="collab-meta-label">{t('collaboration.host.connectedClients')}</span>
              <span className="collab-meta-value">{status.remoteClients}</span>
            </div>
            <div className="collab-meta-item collab-meta-item-wide">
              <span className="collab-meta-label">{t('collaboration.host.fingerprint')}</span>
              <div className="collab-copy-inline">
                <code className="collab-code collab-code-wrap">{status.remote.certificateSha256}</code>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => { void copyText('fp', status.remote.certificateSha256); }}
                >
                  {copiedKey === 'fp' ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === 'fp' ? t('collaboration.copied') : t('collaboration.copy')}
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="collab-subblock">
          <div className="collab-subblock-header">
            <span className="collab-subblock-title">{t('collaboration.invite.title')}</span>
          </div>
          <div className="collab-invite-form">
            <div className="collab-form-row">
              <label className="collab-field">
                <span>{t('collaboration.invite.labelField')}</span>
                <input
                  type="text"
                  className="input"
                  value={inviteLabel}
                  placeholder={t('collaboration.invite.labelPlaceholder')}
                  onChange={(e) => setInviteLabel(e.target.value)}
                />
              </label>
              <label className="collab-field collab-field-ttl">
                <span>{t('collaboration.invite.ttl')}</span>
                <select
                  className="select"
                  value={inviteTtlSecs}
                  onChange={(e) => setInviteTtlSecs(Number(e.target.value))}
                >
                  <option value={300}>5m</option>
                  <option value={900}>15m</option>
                  <option value={3600}>60m</option>
                </select>
              </label>
            </div>

            <div className="collab-form-row collab-role-row">
              <div className="collab-field collab-field-auto">
                <span>{t('collaboration.invite.role')}</span>
                <SegmentedControl<RemoteRole>
                  aria-label={t('collaboration.invite.role')}
                  value={inviteRole}
                  options={roleOptions}
                  onChange={(role) => {
                    setInviteRole(role);
                    if (role !== 'control') setInviteAllowLoan(false);
                    if (role === 'control' && !devicePluginsTouched) {
                      setInviteDevicePlugins(true);
                    }
                  }}
                />
              </div>
              <label className="checkbox-wrapper collab-allow-loan">
                <input
                  type="checkbox"
                  disabled={inviteRole !== 'control'}
                  checked={inviteRole === 'control' && inviteAllowLoan}
                  onChange={(e) => setInviteAllowLoan(e.target.checked)}
                />
                {t('collaboration.invite.allowLoan')}
              </label>
            </div>

            <label className="checkbox-wrapper collab-device-plugins">
              <input
                type="checkbox"
                checked={inviteDevicePlugins}
                onChange={(e) => {
                  setDevicePluginsTouched(true);
                  setInviteDevicePlugins(e.target.checked);
                }}
              />
              {t('collaboration.invite.devicePlugins')}
            </label>

            <div className="collab-field">
              <span>{t('collaboration.invite.ports')}</span>
              {localPorts.length > 0 ? (
                <div className="collab-port-checks">
                  {localPorts.map((port) => (
                    <label key={port.id} className="checkbox-wrapper collab-port-check">
                      <input
                        type="checkbox"
                        checked={invitePorts.includes(port.id)}
                        onChange={() => toggleInvitePort(port.id)}
                      />
                      <span>{port.alias ? `${port.id} (${port.alias})` : port.id}</span>
                    </label>
                  ))}
                </div>
              ) : (
                <span className="collab-empty-hint">{t('collaboration.invite.noLocalPorts')}</span>
              )}
            </div>

            <div className="collab-invite-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!status?.remote.enabled || inviteBusy}
                title={!status?.remote.enabled ? t('collaboration.invite.requireHostRunning') : undefined}
                onClick={() => { void handleGenerateInvite(); }}
              >
                {t('collaboration.invite.generate')}
              </button>
              {!status?.remote.enabled && (
                <span className="collab-empty-hint">{t('collaboration.invite.requireHostRunning')}</span>
              )}
            </div>

            {generatedInvite && (
              <div className="collab-snippet-block">
                <div className="collab-snippet-header">
                  <span>{t('collaboration.invite.resultLabel')}</span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => { void copyText('invite', inviteJsonText); }}
                  >
                    {copiedKey === 'invite' ? <Check size={12} /> : <Copy size={12} />}
                    {copiedKey === 'invite' ? t('collaboration.copied') : t('collaboration.copy')}
                  </button>
                </div>
                <pre className="collab-pre">{inviteJsonText}</pre>
              </div>
            )}
          </div>
        </div>

        <div className="collab-subblock">
          <div className="collab-subblock-header">
            <span className="collab-subblock-title">{t('collaboration.clients.title')}</span>
          </div>
          {clients.length > 0 ? (
            <div className="collab-list">
              {clients.map((client) => (
                <div key={client.clientId} className="collab-list-row">
                  <div className="collab-list-main">
                    <div className="collab-list-title">
                      <strong>{client.label}</strong>
                      <span className={`port-item-badge remote-role role-${client.permissions.role}`}>
                        {t(`collaboration.role.${client.permissions.role}`)}
                      </span>
                      {client.permissions.allowLoan && (
                        <span className="port-item-badge">{t('collaboration.invite.allowLoan')}</span>
                      )}
                      {client.permissions.devicePlugins && (
                        <span className="port-item-badge">{t('collaboration.badge.plugins')}</span>
                      )}
                      {client.revoked && (
                        <span className="collab-status-pill is-revoked">{t('collaboration.clients.revoked')}</span>
                      )}
                    </div>
                    <div className="collab-list-meta">
                      <code>{client.clientId}</code>
                      <span>·</span>
                      <span>
                        {client.permissions.ports.length > 0
                          ? client.permissions.ports.join(', ')
                          : t('collaboration.clients.allPorts')}
                      </span>
                    </div>
                  </div>
                  <div className="collab-list-actions">
                    {!client.revoked && (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={clientActionBusy}
                        onClick={() => setClientDecision({ target: client, kind: 'revoke' })}
                      >
                        {t('collaboration.clients.revoke')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      disabled={clientActionBusy}
                      onClick={() => setClientDecision({ target: client, kind: 'forget' })}
                    >
                      <Trash2 size={12} />
                      {t('collaboration.clients.remove')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="collab-empty-hint">{t('collaboration.clients.empty')}</p>
          )}
        </div>
      </section>

      {/* Card 3: Paired Remote Hosts (Office side) */}
      <section className="collab-card">
        <div className="collab-card-header">
          <div className="collab-card-title-row">
            <Globe size={15} className="collab-card-icon" aria-hidden="true" />
            <h3>{t('collaboration.client.title')}</h3>
          </div>
        </div>

        <div className="collab-subblock">
          <div className="collab-subblock-header">
            <span className="collab-subblock-title">{t('collaboration.pair.title')}</span>
          </div>
          <textarea
            className="input collab-invite-textarea"
            rows={4}
            value={inviteInput}
            placeholder={t('collaboration.pair.placeholder')}
            onChange={(e) => {
              setInviteInput(e.target.value);
              setPreview(null);
            }}
          />
          <div className="collab-pair-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={!inviteInput.trim() || inspectBusy}
              onClick={() => { void handleInspectInvite(); }}
            >
              {t('collaboration.pair.inspect')}
            </button>
          </div>

          {preview && (
            <div className="collab-preview-box">
              <div className="collab-meta-grid">
                <div className="collab-meta-item">
                  <span className="collab-meta-label">{t('collaboration.pair.previewEndpoint')}</span>
                  <code className="collab-code">{preview.endpoint}</code>
                </div>
                <div className="collab-meta-item">
                  <span className="collab-meta-label">{t('collaboration.pair.previewRole')}</span>
                  <span>{preview.role ? t(`collaboration.role.${preview.role}`) : 'observe'}</span>
                </div>
                <div className="collab-meta-item">
                  <span className="collab-meta-label">{t('collaboration.pair.previewPlugins')}</span>
                  <span>{preview.devicePlugins ? t('collaboration.pair.previewPluginsAllowed') : t('collaboration.pair.previewPluginsDisabled')}</span>
                </div>
                <div className="collab-meta-item collab-meta-item-wide">
                  <span className="collab-meta-label">{t('collaboration.pair.previewFingerprint')}</span>
                  <code className="collab-code collab-code-wrap">{preview.certificateSha256}</code>
                </div>
                <div className="collab-meta-item collab-meta-item-wide">
                  <span className="collab-meta-label">{t('collaboration.pair.previewPorts')}</span>
                  <span>
                    {preview.ports.length > 0
                      ? preview.ports.join(', ')
                      : t('collaboration.clients.allPorts')}
                  </span>
                </div>
              </div>
              {preview.expired && (
                <div className="collab-preview-expired" role="alert">
                  <ShieldAlert size={13} aria-hidden="true" />
                  {t('collaboration.pair.expiredWarning')}
                </div>
              )}
              <div className="collab-form-row">
                <label className="collab-field">
                  <span>{t('collaboration.pair.profileId')}</span>
                  <input
                    type="text"
                    className="input"
                    value={profileId}
                    placeholder="lab-bench-1"
                    onChange={(e) => setProfileId(e.target.value)}
                  />
                </label>
                <label className="collab-field">
                  <span>{t('collaboration.pair.labelOverride')}</span>
                  <input
                    type="text"
                    className="input"
                    value={labelOverride}
                    placeholder={preview.label || 'Lab Workbench'}
                    onChange={(e) => setLabelOverride(e.target.value)}
                  />
                </label>
              </div>
              <div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!profileId.trim() || preview.expired || pairBusy}
                  onClick={() => { void handlePairAndConnect(); }}
                >
                  {t('collaboration.pair.confirmAndConnect')}
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="collab-subblock">
          <div className="collab-subblock-header">
            <span className="collab-subblock-title">{t('collaboration.profiles.title')}</span>
          </div>
          {profiles.length > 0 ? (
            <div className="collab-list">
              {profiles.map((profile) => {
                const connected = profile.status === 'connected';
                const connecting = profile.status === 'connecting';
                const actionBusy = profileBusyId === profile.id;
                return (
                  <div key={profile.id} className="collab-list-row">
                    <div className="collab-list-main">
                      <div className="collab-list-title">
                        <span className={`status-dot ${profile.status}`} />
                        <strong>{profile.label}</strong>
                        <span className={`port-item-badge remote-role role-${profile.role}`}>
                          {t(`collaboration.role.${profile.role}`)}
                        </span>
                        {profile.devicePlugins && (
                          <span className="port-item-badge">{t('collaboration.badge.plugins')}</span>
                        )}
                        <span className="collab-meta-count">
                          {t('collaboration.profiles.portCount', { count: profile.portCount })}
                        </span>
                      </div>
                      <div className="collab-list-meta">
                        <code>{profile.endpoint}</code>
                        <span>·</span>
                        <span>{t(`sidebar.port.status.${profile.status}`)}</span>
                      </div>
                      {profile.error && (
                        <div className="collab-list-error">{profile.error}</div>
                      )}
                    </div>
                    <div className="collab-list-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={actionBusy}
                        onClick={() => { void handleProfileConnectToggle(profile); }}
                      >
                        {(connected || connecting) ? <Unplug size={12} /> : <PlugZap size={12} />}
                        {(connected || connecting) ? t('sidebar.remoteHosts.disconnect') : t('sidebar.remoteHosts.connect')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={actionBusy || connecting}
                        onClick={() => setConfirmRemoveProfile(profile)}
                      >
                        <Trash2 size={12} />
                        {t('collaboration.profiles.remove')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="collab-empty-hint">{t('collaboration.profiles.empty')}</p>
          )}
        </div>
      </section>

      <ConfirmDialog
        open={clientDecision !== null}
        portal
        title={t(clientDecision?.kind === 'forget' ? 'collaboration.clients.removeTitle' : 'collaboration.clients.revokeTitle')}
        message={t(clientDecision?.kind === 'forget' ? 'collaboration.clients.removeMessage' : 'collaboration.clients.revokeMessage', {
          name: clientDecision?.target.label ?? '',
        })}
        confirmLabel={t('confirmDialog.confirm')}
        cancelLabel={t('confirmDialog.cancel')}
        danger
        onConfirm={() => { void handleClientDecision(); }}
        onCancel={() => setClientDecision(null)}
      />

      <ConfirmDialog
        open={confirmRemoveProfile !== null}
        portal
        title={t('collaboration.profiles.removeTitle')}
        message={t('collaboration.profiles.removeMessage', { name: confirmRemoveProfile?.label ?? '' })}
        confirmLabel={t('confirmDialog.confirm')}
        cancelLabel={t('confirmDialog.cancel')}
        danger
        onConfirm={() => { void handleRemoveProfile(); }}
        onCancel={() => setConfirmRemoveProfile(null)}
      />
    </div>
  );
};

export default CollaborationSettings;
