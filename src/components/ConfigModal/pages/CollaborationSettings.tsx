import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { open, save } from '@tauri-apps/plugin-dialog';
import {
  Archive, BookOpen, Check, Copy, FolderDown, FolderPlus,
  Lock, RefreshCw, RotateCcw, Sparkles, Terminal,
} from 'lucide-react';
import { useAppStore } from '../../../stores/useAppStore';
import {
  controlService,
  eventService,
  type CliMcpEnvironmentDto,
  type CollaborationStatusDto,
  type ExportAgentKitResultDto,
  type InstallAgentSkillResultDto,
  type PluginToolDescriptorDto,
  type RemoteProfileSummaryDto,
} from '../../../services/tauri';
import { isRemotePort } from '../../../utils/portCapabilities';
import { notifyError, notifyInfo, notifySuccess } from '../../../stores/useToastStore';
import { openHelpCenter } from '../../../utils/help/helpNavigation';
import { SegmentedControl } from '../../shared/SegmentedControl';
import { useCopyFeedback } from './collaborationShared';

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

function formatExpiry(expiresAtMs: number | undefined, neverLabel: string, expiredLabel: string): string {
  if (!expiresAtMs) return neverLabel;
  const remainingSec = Math.round((expiresAtMs - Date.now()) / 1000);
  if (remainingSec <= 0) return expiredLabel;
  if (remainingSec < 60) return `${remainingSec}s`;
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}m ${secs}s`;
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
    : 'Check `~/.agents/skills/hypercom-serial/SKILL.md` (or `~/.claude/skills/hypercom-serial/SKILL.md` / `~/.codex/skills/hypercom-serial/SKILL.md` / `~/.cursor/skills/hypercom-serial/SKILL.md`), or install the skill from HyperCom -> Settings -> AI Collaboration.';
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

interface EnvironmentStatusCardProps {
  status: CollaborationStatusDto | null;
  cliEnv: CliMcpEnvironmentDto | null;
  pathBusy: boolean;
  pathFeedback: string | null;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
  onEnsurePath: () => void;
}

/** Card showing local IPC service readiness and `hypercomctl` CLI / PATH status. */
const EnvironmentStatusCard: React.FC<EnvironmentStatusCardProps> = ({
  status,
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
    <section className="collab-card">
      <div className="collab-card-header">
        <div className="collab-card-title-row">
          <Terminal size={15} className="collab-card-icon" aria-hidden="true" />
          <h3>{t('collaboration.local.title')}</h3>
        </div>
        <div className="collab-inline-badges">
          <span className={`collab-status-pill ${status?.localRunning ? 'is-live' : 'is-off'}`}>
            {status?.localRunning ? t('collaboration.status.running') : t('collaboration.status.stopped')}
          </span>
          {cliEnv && (
            <span className={`collab-status-pill ${cliEnv.inUserPath ? 'is-live' : 'is-off'}`}>
              {cliEnv.inUserPath ? t('collaboration.env.inPath') : t('collaboration.env.notInPath')}
            </span>
          )}
        </div>
      </div>

      <div className="collab-meta-grid collab-status-strip">
        <div className="collab-meta-item">
          <span className="collab-meta-label">{t('collaboration.local.endpoint')}</span>
          <code className="collab-code">{status?.localEndpoint || '—'}</code>
        </div>
        <div className="collab-meta-item">
          <span className="collab-meta-label">{t('collaboration.local.clients')}</span>
          <span className="collab-meta-value">{status?.localClients ?? 0}</span>
        </div>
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
    </section>
  );
};

interface AiSetupCardProps {
  cliEnv: CliMcpEnvironmentDto | null;
  profiles: RemoteProfileSummaryDto[];
  targetProfileId: string;
  targetLabel: string;
  skillBusyTarget: string | null;
  lastSkillResult: InstallAgentSkillResultDto | null;
  workbenchTab: WorkbenchTab;
  mcpClient: McpClientId;
  useAbsPath: boolean;
  mcpConfigText: string;
  mcpConfigLocation: string;
  cliAvailable: boolean;
  hasCliPath: boolean;
  cliSnippets: Array<{ id: string; titleKey: string; command: string }>;
  samplePort: string;
  exposedTools: PluginToolDescriptorDto[];
  copiedKey: string | null;
  onTargetProfileChange: (profileId: string) => void;
  onInstallSkillTarget: (targetDir: string) => void;
  onInstallSkillCustom: () => void;
  onTabChange: (tab: WorkbenchTab) => void;
  onMcpClientChange: (client: McpClientId) => void;
  onUseAbsPathChange: (checked: boolean) => void;
  onCopyPrompt: () => void;
  onCopy: (key: string, text: string) => void;
}

/** Guided AI Agent onboarding card: target host binding, Skill installer, and MCP/CLI/Tools workbench. */
const AiSetupCard: React.FC<AiSetupCardProps> = ({
  cliEnv,
  profiles,
  targetProfileId,
  targetLabel,
  skillBusyTarget,
  lastSkillResult,
  workbenchTab,
  mcpClient,
  useAbsPath,
  mcpConfigText,
  mcpConfigLocation,
  cliAvailable,
  hasCliPath,
  cliSnippets,
  samplePort,
  exposedTools,
  copiedKey,
  onTargetProfileChange,
  onInstallSkillTarget,
  onInstallSkillCustom,
  onTabChange,
  onMcpClientChange,
  onUseAbsPathChange,
  onCopyPrompt,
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
    <section className="collab-card">
      <div className="collab-card-header">
        <div className="collab-card-title-row">
          <Sparkles size={15} className="collab-card-icon" aria-hidden="true" />
          <h3>{t('collaboration.setup.cardTitle')}</h3>
        </div>
      </div>

      {/* Shared Target Host selector governing MCP config, AI prompt, CLI snippets, and Kit export */}
      <div className="collab-target-bar">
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
        <span className="collab-empty-hint">{t('collaboration.setup.targetHint')}</span>
      </div>

      {/* Step 1: Install hypercom-serial Skill */}
      <div className="collab-subblock">
        <div className="collab-subblock-header">
          <span className="collab-subblock-title">
            <span className="collab-step-badge" aria-hidden="true">1</span>
            {t('collaboration.setup.step1')}
          </span>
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
        <p className="collab-empty-hint">{t('collaboration.setup.step1Hint')}</p>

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
                    className={`btn btn-sm${target.detected && !target.installed ? ' btn-primary' : ''}`}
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

      {/* Step 2: Configure MCP Server & Workbench */}
      <div className="collab-subblock">
        <div className="collab-subblock-header">
          <span className="collab-subblock-title">
            <span className="collab-step-badge" aria-hidden="true">2</span>
            {t('collaboration.setup.step2')}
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
                <div className="collab-snippet-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={onCopyPrompt}
                  >
                    {copiedKey === 'ai-prompt' ? <Check size={12} /> : <Sparkles size={12} aria-hidden="true" />}
                    {copiedKey === 'ai-prompt' ? t('collaboration.copied') : t('collaboration.kit.copyPrompt')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => onCopy('mcp-config', mcpConfigText)}
                  >
                    {copiedKey === 'mcp-config' ? <Check size={12} /> : <Copy size={12} />}
                    {copiedKey === 'mcp-config' ? t('collaboration.copied') : t('collaboration.copy')}
                  </button>
                </div>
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
    </section>
  );
};

interface AgentKitExportCardProps {
  targetLabel: string;
  includeBinary: boolean;
  includeSnapshot: boolean;
  kitBusy: boolean;
  lastKitResult: ExportAgentKitResultDto | null;
  onIncludeBinaryChange: (checked: boolean) => void;
  onIncludeSnapshotChange: (checked: boolean) => void;
  onExportZip: () => void;
  onExportDir: () => void;
}

/** Card for exporting portable offline Agent Kits (.zip or directory). */
const AgentKitExportCard: React.FC<AgentKitExportCardProps> = ({
  targetLabel,
  includeBinary,
  includeSnapshot,
  kitBusy,
  lastKitResult,
  onIncludeBinaryChange,
  onIncludeSnapshotChange,
  onExportZip,
  onExportDir,
}) => {
  const { t } = useTranslation();

  return (
    <section className="collab-card">
      <div className="collab-card-header">
        <div className="collab-card-title-row">
          <Archive size={15} className="collab-card-icon" aria-hidden="true" />
          <h3>{t('collaboration.kit.title')}</h3>
        </div>
        <span className="collab-badge">{targetLabel}</span>
      </div>
      <p className="collab-empty-hint">{t('collaboration.kit.cardHint')}</p>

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
    </section>
  );
};

/** Settings page for AI Agent (Skill / MCP), hypercomctl CLI, Agent Kit export, and active port leases. */
const CollaborationSettings: React.FC = () => {
  const { t } = useTranslation();
  const ports = useAppStore((s) => s.ports);
  const localPorts = useMemo(() => ports.filter((p) => !isRemotePort(p)), [ports]);

  const [status, setStatus] = useState<CollaborationStatusDto | null>(null);
  const [profiles, setProfiles] = useState<RemoteProfileSummaryDto[]>([]);
  const [cliEnv, setCliEnv] = useState<CliMcpEnvironmentDto | null>(null);
  const [exposedTools, setExposedTools] = useState<PluginToolDescriptorDto[]>([]);
  const [loading, setLoading] = useState(false);
  const { copiedKey, copyText } = useCopyFeedback();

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

      const [collabRes, profilesRes, envRes, toolsRes] = await Promise.allSettled([
        controlService.getCollaborationStatus(),
        controlService.remoteClientListProfiles(),
        envPromise,
        toolsPromise,
      ]);
      if (request !== latestLoad.current) return;
      if (collabRes.status === 'fulfilled') {
        setStatus(collabRes.value ?? null);
      } else {
        notifyError(collabRes.reason);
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
  }, []);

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
  const targetLabel = selectedProfile
    ? `${selectedProfile.label} (${selectedProfile.id})`
    : t('collaboration.kit.targetLocal');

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

  const activeLoans = status?.activeLoans ?? [];

  return (
    <div className="config-page collaboration-settings">
      <div className="config-page-top-bar">
        <p className="config-page-summary">{t('collaboration.summary')}</p>
        <div className="collab-top-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => { void openHelpCenter({ articleId: 'collaboration' }); }}
          >
            <BookOpen size={13} aria-hidden="true" />
            {t('collaboration.kit.openGuide')}
          </button>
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
      </div>

      <EnvironmentStatusCard
        status={status}
        cliEnv={cliEnv}
        pathBusy={pathBusy}
        pathFeedback={pathFeedback}
        copiedKey={copiedKey}
        onCopy={(key, text) => { void copyText(key, text); }}
        onEnsurePath={() => { void handleEnsurePath(); }}
      />

      <AiSetupCard
        cliEnv={cliEnv}
        profiles={profiles}
        targetProfileId={targetProfileId}
        targetLabel={targetLabel}
        skillBusyTarget={skillBusyTarget}
        lastSkillResult={lastSkillResult}
        workbenchTab={workbenchTab}
        mcpClient={mcpClient}
        useAbsPath={useAbsPath}
        mcpConfigText={mcpConfigText}
        mcpConfigLocation={mcpConfigLocation}
        cliAvailable={Boolean(cliEnv?.cliAvailable)}
        hasCliPath={Boolean(cliEnv?.cliPath)}
        cliSnippets={cliSnippets}
        samplePort={samplePort}
        exposedTools={exposedTools}
        copiedKey={copiedKey}
        onTargetProfileChange={setTargetProfileId}
        onInstallSkillTarget={(dir) => { void handleInstallSkill(dir); }}
        onInstallSkillCustom={() => { void handleInstallSkillCustom(); }}
        onTabChange={setWorkbenchTab}
        onMcpClientChange={setMcpClient}
        onUseAbsPathChange={setUseAbsPath}
        onCopyPrompt={() => { void copyText('ai-prompt', aiSetupPrompt); }}
        onCopy={(key, text) => { void copyText(key, text); }}
      />

      <AgentKitExportCard
        targetLabel={targetLabel}
        includeBinary={includeBinary}
        includeSnapshot={includeSnapshot}
        kitBusy={kitBusy}
        lastKitResult={lastKitResult}
        onIncludeBinaryChange={setIncludeBinary}
        onIncludeSnapshotChange={setIncludeSnapshot}
        onExportZip={() => { void handleExportKit('zip'); }}
        onExportDir={() => { void handleExportKit('directory'); }}
      />

      <section className="collab-card">
        <div className="collab-card-header">
          <div className="collab-card-title-row">
            <Lock size={15} className="collab-card-icon" aria-hidden="true" />
            <h3>{t('collaboration.leases.title')}</h3>
          </div>
          {activeLoans.length > 0 && (
            <span className="collab-status-pill is-live">{activeLoans.length}</span>
          )}
        </div>
        <p className="collab-empty-hint">{t('collaboration.leases.cardHint')}</p>

        {activeLoans.length > 0 ? (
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
                {activeLoans.map((loan) => (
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
      </section>
    </div>
  );
};

export default CollaborationSettings;
