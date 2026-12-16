import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BookOpen, Check, Copy, Globe, KeyRound, Play, PlugZap,
  RefreshCw, ShieldAlert, Square, Trash2, Unplug,
} from 'lucide-react';
import { useAppStore } from '../../../stores/useAppStore';
import { formatPortDisplayLabel } from '../../../utils/portCapabilities';
import {
  controlService,
  eventService,
  type CollaborationStatusDto,
  type InvitePreviewDto,
  type RemoteClientDto,
  type RemoteInviteDto,
  type RemoteProfileSummaryDto,
} from '../../../services/tauri';
import type { RemoteRole } from '../../../types';
import { isRemotePort } from '../../../utils/portCapabilities';
import { notifyError, notifySuccess } from '../../../stores/useToastStore';
import { openHelpCenter } from '../../../utils/help/helpNavigation';
import { SegmentedControl } from '../../shared/SegmentedControl';
import ConfirmDialog from '../../shared/ConfirmDialog';
import { useCopyFeedback } from './collaborationShared';

function suggestProfileId(preview: InvitePreviewDto): string {
  const base = (preview.label || preview.serverId || 'remote-host')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return base || 'remote-host';
}

/** Settings page for pinned TLS 1.3 remote serial connections (client pairing and host sharing). */
const RemoteSettings: React.FC = () => {
  const { t } = useTranslation();
  const ports = useAppStore((s) => s.ports);
  const localPorts = useMemo(() => ports.filter((p) => !isRemotePort(p)), [ports]);

  const [status, setStatus] = useState<CollaborationStatusDto | null>(null);
  const [clients, setClients] = useState<RemoteClientDto[]>([]);
  const [profiles, setProfiles] = useState<RemoteProfileSummaryDto[]>([]);
  const [loading, setLoading] = useState(false);
  const { copiedKey, copyText } = useCopyFeedback();

  // Client pairing & saved remote profiles
  const [inviteInput, setInviteInput] = useState('');
  const [preview, setPreview] = useState<InvitePreviewDto | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);
  const [profileId, setProfileId] = useState('');
  const [labelOverride, setLabelOverride] = useState('');
  const [pairBusy, setPairBusy] = useState(false);
  const [profileBusyId, setProfileBusyId] = useState<string | null>(null);
  const [confirmRemoveProfile, setConfirmRemoveProfile] = useState<RemoteProfileSummaryDto | null>(null);

  // Host server, invite generator & paired clients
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

  const latestLoad = useRef(0);
  const loadAll = useCallback(async () => {
    const request = ++latestLoad.current;
    setLoading(true);
    try {
      const [collabRes, clientsRes, profilesRes] = await Promise.allSettled([
        controlService.getCollaborationStatus(),
        controlService.remoteHostListClients(),
        controlService.remoteClientListProfiles(),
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
        setProfiles(Array.isArray(profilesRes.value) ? profilesRes.value : []);
      } else {
        notifyError(profilesRes.reason);
      }
    } finally {
      if (request === latestLoad.current) setLoading(false);
    }
  }, [listenAddrTouched]);

  useEffect(() => {
    let cancelled = false;
    void loadAll();
    let unlistenHosts: (() => void) | undefined;
    if (typeof eventService?.onRemoteHostsChanged === 'function') {
      void eventService.onRemoteHostsChanged(() => {
        if (!cancelled) void loadAll();
      }).then((fn) => {
        if (cancelled) fn();
        else unlistenHosts = fn;
      }).catch(() => {});
    }
    return () => {
      cancelled = true;
      unlistenHosts?.();
    };
  }, [loadAll]);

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

  const connectedProfileCount = profiles.filter((p) => p.status === 'connected').length;
  const inviteJsonText = generatedInvite ? JSON.stringify(generatedInvite, null, 2) : '';

  return (
    <div className="config-page collaboration-settings">
      <div className="config-page-top-bar">
        <p className="config-page-summary">{t('remote.summary')}</p>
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

      {/* Card 1: Client Mode — Saved Remote Hosts & Pairing */}
      <section className="collab-card">
        <div className="collab-card-header">
          <div className="collab-card-title-row">
            <Globe size={15} className="collab-card-icon" aria-hidden="true" />
            <h3>{t('collaboration.client.title')}</h3>
          </div>
          {profiles.length > 0 && (
            <span className={`collab-status-pill ${connectedProfileCount > 0 ? 'is-live' : 'is-off'}`}>
              {t('remote.client.connectedCount', { connected: connectedProfileCount, total: profiles.length })}
            </span>
          )}
        </div>
        <p className="collab-empty-hint">{t('remote.client.cardHint')}</p>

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

        <div className="collab-subblock">
          <div className="collab-subblock-header">
            <span className="collab-subblock-title">{t('collaboration.pair.title')}</span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!inviteInput.trim() || inspectBusy}
              onClick={() => { void handleInspectInvite(); }}
            >
              {t('collaboration.pair.inspect')}
            </button>
          </div>
          <p className="collab-empty-hint">{t('remote.pair.hint')}</p>
          <textarea
            className="input collab-invite-textarea"
            rows={3}
            value={inviteInput}
            placeholder={t('collaboration.pair.placeholder')}
            onChange={(e) => {
              setInviteInput(e.target.value);
              setPreview(null);
            }}
          />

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
      </section>

      {/* Card 2: Host Mode — Share Local Serial Ports over TLS 1.3 */}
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
        <p className="collab-empty-hint">{t('remote.host.cardHint')}</p>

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
            </div>

            <div className="collab-field">
              <span>{t('remote.host.permsLabel')}</span>
              <div className="collab-perm-group">
                <label className="checkbox-wrapper collab-allow-loan">
                  <input
                    type="checkbox"
                    disabled={inviteRole !== 'control'}
                    checked={inviteRole === 'control' && inviteAllowLoan}
                    onChange={(e) => setInviteAllowLoan(e.target.checked)}
                  />
                  {t('collaboration.invite.allowLoan')}
                </label>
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
              </div>
            </div>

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
                      <span>{formatPortDisplayLabel(port, port.id)}</span>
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

export default RemoteSettings;
