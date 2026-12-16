import React, { useRef, useState, useSyncExternalStore } from 'react';
import { useDialogLifecycle } from '../shared/useDialogLifecycle';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Link2, Settings2, X } from 'lucide-react';
import { useAppStore } from '../../stores/useAppStore';
import { useTerminalStore } from '../../stores/useTerminalStore';
import { timelineCoordinator, type DragSyncPolicy, type TimelineMemberSnapshot, type TimelineStatus } from '../../utils/timeline';
import { usePluginViewOverlay } from '../shared/usePluginViewOverlay';
import { SegmentedControl } from '../shared/SegmentedControl';
import ConfirmDialog from '../shared/ConfirmDialog';
import { safeCssColor } from '../../utils/cssColor';
import { formatTimelineTime as clockLabel } from '../../utils/timeFormat';
import { formatPortDisplayLabel } from '../../utils/portCapabilities';
import './TimelineControls.css';

let panelSlot: string | null = null;
const panelListeners = new Set<() => void>();
export function openTimelinePanel(slotId: string): void {
  panelSlot = slotId;
  panelListeners.forEach(listener => listener());
}
function closePanel(): void { panelSlot = null; panelListeners.forEach(listener => listener()); }
const subscribePanel = (listener: () => void) => { panelListeners.add(listener); return () => { panelListeners.delete(listener); }; };
export function useTimelineSnapshot() {
  return useSyncExternalStore(timelineCoordinator.subscribe, timelineCoordinator.getSnapshot);
}
/** Stable primitive snapshot: row rendering and source scroll never redraw a terminal shell. */
export function useTimelineMembership(slotId?: string): string | null {
  return useSyncExternalStore(timelineCoordinator.subscribe, () => slotId ? timelineCoordinator.groupForSlot(slotId)?.id ?? null : null);
}

function useGroupLabel(tabId: string): string {
  return useSyncExternalStore(timelineCoordinator.subscribe, () => {
    const groups = timelineCoordinator.getSnapshot().groups;
    const index = groups.findIndex(group => group.memberSlots.includes(tabId));
    return index >= 0 ? `G${index + 1}` : '';
  });
}

/** Persisted group name, so the compact tab label can be traced back to the panel title. */
function useGroupName(tabId: string): string {
  return useSyncExternalStore(timelineCoordinator.subscribe, () => timelineCoordinator.groupForSlot(tabId)?.name ?? '');
}

type AlignmentTone = 'ok' | 'pending' | 'misaligned' | 'unavailable' | 'idle';
const ALIGNED_STATUSES: ReadonlySet<TimelineStatus> = new Set<TimelineStatus>(['exact', 'nearest']);
const PENDING_STATUSES: ReadonlySet<TimelineStatus> = new Set<TimelineStatus>(['loading', 'held', 'slow']);
/** Member-level alignment tone; only deviations from `ok` reach the panel body.
 *
 *  A *settled* status always wins, so LIVE preview ticks (a seek is re-enqueued every
 *  ~66ms) can no longer make the badge flip between「对齐中…」and its real status.
 *  `pending`/`inFlight` are consulted only while no result has settled yet — that is
 *  the first seek after a group is created. A member with neither a result nor an
 *  in-flight seek (`idle`) is silent: e.g. a group created on an empty or fully
 *  filtered terminal never gets an anchor, so no seek is ever issued and「对齐中…」
 *  would otherwise stay on screen forever. `loading`/`held`/`slow` are themselves
 *  settled, in-progress statuses. */
function alignmentTone(member: TimelineMemberSnapshot): AlignmentTone {
  if (member.state !== 'active') return 'unavailable';
  if (!member.status) return member.pending || member.inFlight ? 'pending' : 'idle';
  if (PENDING_STATUSES.has(member.status)) return 'pending';
  return ALIGNED_STATUSES.has(member.status) ? 'ok' : 'misaligned';
}
/** Coordinator reasons are machine tokens; only known ones may be shown to users. */
const REASON_KEYS: Readonly<Record<string, string>> = {
  'mapping-required': 'timeline.reason.mapping-required',
  'adapter-unavailable': 'timeline.reason.adapter-unavailable',
};

export const TimelineButton: React.FC<{ tabId: string }> = ({ tabId }) => {
  const { t } = useTranslation();
  const groupId = useTimelineMembership(tabId);
  const groupLabel = useGroupLabel(tabId);
  const groupName = useGroupName(tabId);
  const groupColor = useSyncExternalStore(timelineCoordinator.subscribe, () => safeCssColor(timelineCoordinator.groupForSlot(tabId)?.color) ?? '');
  // The compact G-label is positional; the group's own name is what the panel title shows.
  const title = groupLabel
    ? [groupLabel, groupName && groupName !== groupLabel ? groupName : '', t('timeline.manage')].filter(Boolean).join(' · ')
    : t('timeline.manage');
  return <button type="button" className={`icon-btn timeline-entry${groupId ? ' active' : ''}`}
    style={{ color: groupColor || undefined }} aria-label={t('timeline.manage')} title={title} onClick={() => openTimelinePanel(tabId)}>
    <Link2 size={13} />
  </button>;
};

export const TimelineBadge: React.FC<{ tabId: string }> = ({ tabId }) => {
  const { t } = useTranslation();
  const groupId = useTimelineMembership(tabId);
  const groupLabel = useGroupLabel(tabId);
  const groupName = useGroupName(tabId);
  const groupColor = useSyncExternalStore(timelineCoordinator.subscribe, () => safeCssColor(timelineCoordinator.groupForSlot(tabId)?.color) ?? '');
  if (!groupId) return null;
  const title = groupName && groupName !== groupLabel
    ? `${groupLabel} · ${groupName} · ${t('timeline.manage')}`
    : `${groupLabel} · ${t('timeline.manage')}`;
  return (
    <button
      type="button"
      className="timeline-badge"
      style={{ color: groupColor || undefined }}
      title={title}
      aria-label={title}
      onClick={(event) => { event.stopPropagation(); openTimelinePanel(tabId); }}
    >
      <Link2 size={10} aria-hidden="true" />
      {groupLabel}
    </button>
  );
};

const TimelinePanel: React.FC<{ slotId: string }> = ({ slotId }) => {
  const { t } = useTranslation();
  const snapshot = useTimelineSnapshot();
  const tabs = useAppStore(state => state.tabs);
  const ports = useAppStore(state => state.ports);
  const group = snapshot.groups.find(item => item.memberSlots.includes(slotId));
  // Only groups that still hold members can be joined; empty leftovers are not offered.
  const joinableGroups = snapshot.groups.filter(item => item.memberSlots.length > 0 && item.id !== group?.id);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState<string[]>(() => group ? [...group.memberSlots] : [slotId]);
  const originalSelection = useRef(selected);
  const [joinExisting, setJoinExisting] = useState(false);
  const [joinGroupId, setJoinGroupId] = useState(joinableGroups[0]?.id ?? '');
  const [error, setError] = useState('');
  const [confirmDissolve, setConfirmDissolve] = useState(false);
  const dialogRef = useRef<HTMLElement>(null);
  const initialFocusRef = useRef<HTMLInputElement | HTMLSelectElement | null>(null);
  const sourceIds = group ? [...new Set([...group.mappings.map(mapping => mapping.sourceId),
    ...group.memberSlots.map(slot => timelineCoordinator.participantForSlot(slot)?.sourceId).filter((id): id is string => !!id)])] : [];
  const mappings = sourceIds.map(sourceId => group!.mappings.find(mapping => mapping.sourceId === sourceId)
    ?? { sourceId, sourceTimeMs: 0, groupTimeMs: 0 });
  const selectedSlots = selected.filter(id => tabs.some(tab => tab.id === id));
  // Checking a view that already belongs to another group moves it; say so instead of moving it silently.
  const movingFromOtherGroup = selectedSlots.some(id => {
    const owner = snapshot.groups.find(item => item.memberSlots.includes(id));
    return !!owner && owner.id !== group?.id;
  });
  const footerHint = !selectedSlots.length ? t('timeline.noMembersHint')
    : movingFromOtherGroup ? t('timeline.moveHint') : '';
  // Misalignment has to be visible without expanding Advanced: one tone per member plus a group summary.
  const memberBySlot = new Map((group?.members ?? []).map(member => [member.slotId, member]));
  const tones = Array.from(memberBySlot.values()).map(alignmentTone);
  const misalignedCount = tones.filter(tone => tone === 'misaligned' || tone === 'unavailable').length;
  const settlingCount = tones.filter(tone => tone === 'pending').length;
  const allUnavailable = !!group && group.members.length > 0 && group.members.every(member => member.state === 'unavailable');
  const mappingRequired = (group?.members ?? []).some(member => member.reason === 'mapping-required');

  const ready = usePluginViewOverlay(true, dialogRef, true);
  useDialogLifecycle({ open: ready, dialogRef, onClose: closePanel, initialFocusRef });
  const action = (work: () => void) => { try { work(); setError(''); } catch (cause) { setError(String(cause)); } };
  const alignEvent = () => {
    if (!group) return;
    const sources = new Set<string>();
    try {
      for (const member of group.memberSlots) {
        const participant = timelineCoordinator.participantForSlot(member);
        const anchor = timelineCoordinator.readSlotAnchor(member);
        if (!participant || !anchor || sources.has(participant.sourceId)) continue;
        sources.add(participant.sourceId);
        timelineCoordinator.setMapping(group.id, { sourceId: participant.sourceId, sourceTimeMs: anchor.timeMs, groupTimeMs: 0, clockEpoch: participant.clockEpoch });
      }
      if (sources.size === 0) {
        setError(t('timeline.alignHereNoAnchor'));
        return;
      }
      timelineCoordinator.seek(group.id, 0);
      setError('');
    } catch (cause) {
      setError(String(cause));
    }
  };
  // Leaving a two-member group would strand a one-member group, so it dissolves instead.
  const leaveGroup = () => action(() => {
    if (!group) return;
    if (group.memberSlots.length <= 2) timelineCoordinator.deleteGroup(group.id);
    else timelineCoordinator.removeMember(slotId);
    closePanel();
  });
  const dissolveGroup = () => action(() => {
    if (!group) return;
    timelineCoordinator.deleteGroup(group.id);
    closePanel();
  });
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedSlots.length) return;
    action(() => {
      if (group) {
        // Add first so removing the initiating tab cannot discard the target group.
        for (const id of selectedSlots) timelineCoordinator.addMember(group.id, id);
        for (const id of group.memberSlots) if (!selectedSlots.includes(id)) timelineCoordinator.removeMember(id);
      } else if (joinExisting) {
        if (!snapshot.groups.some(item => item.id === joinGroupId)) return;
        for (const id of selectedSlots) timelineCoordinator.addMember(joinGroupId, id);
      } else {
        const origin = selectedSlots.includes(slotId) ? slotId : selectedSlots[0];
        const anchor = timelineCoordinator.readSlotAnchor(origin);
        const originGroup = timelineCoordinator.groupForSlot(origin);
        const originTab = tabs.find(tab => tab.id === origin);
        // Joining a group must not silently turn an already pinned live view into history browsing.
        const following = originGroup ? originGroup.mode === 'live'
          : originTab?.kind === 'serial' && useTerminalStore.getState().terminals[originTab.portId]?.scrollLocked === true;
        const colors = ['#60a5fa', '#f59e0b', '#34d399', '#c084fc', '#fb7185'];
        const id = timelineCoordinator.createGroup({ name: name.trim() || `G${snapshot.groups.length + 1}`, color: colors[snapshot.groups.length % colors.length], memberSlots: selectedSlots, anchor: anchor ?? undefined, originSlotId: origin, referenceSourceId: timelineCoordinator.participantForSlot(origin)?.sourceId });
        if (following && timelineCoordinator.canSetLive(id)) timelineCoordinator.setMode(id, 'live');
      }
      closePanel();
    });
  };
  const sourceLabel = (sourceId: string) => tabs.filter(tab => timelineCoordinator.participantForSlot(tab.id)?.sourceId === sourceId).map(tab => tab.title).join(' / ') || sourceId;

  const firstFocusableMemberTabId = group
    ? (tabs.find(tab => {
        const participant = timelineCoordinator.participantForSlot(tab.id);
        return !(!participant && !originalSelection.current.includes(tab.id));
      })?.id ?? tabs[0]?.id)
    : undefined;

  return <div data-plugin-view-cutout className="modal-overlay timeline-modal-overlay" style={{ visibility: ready ? 'visible' : 'hidden' }} onMouseDown={event => { if (event.target === event.currentTarget) closePanel(); }}>
    <section ref={dialogRef} tabIndex={-1} className="timeline-panel" role="dialog" aria-modal="true" aria-labelledby="timeline-panel-title" aria-describedby="timeline-panel-description">
      <header className="timeline-panel-header">
        <div className="timeline-panel-heading">
          <h2 id="timeline-panel-title">{t('timeline.title')}</h2>
          <p id="timeline-panel-description">{t('timeline.description')}</p>
        </div>
        <button type="button" className="icon-btn" title={t('timeline.close')} aria-label={t('timeline.close')} onClick={closePanel}><X size={16} /></button>
      </header>
      <form className="timeline-panel-form" onSubmit={submit}>
        <div className="timeline-panel-body">
          {group ? <div className="timeline-group-bar">
            <span className="timeline-group-dot" style={{ background: safeCssColor(group.color) ?? undefined }} aria-hidden="true" />
            <strong title={group.name}>{group.name}</strong>
            <span className="timeline-group-count">{t('timeline.memberCount', { count: group.memberSlots.length })}</span>
            {!!(misalignedCount || settlingCount) && <span className={`timeline-group-status${misalignedCount ? ' is-misaligned' : ''}`}>
              {misalignedCount ? t('timeline.misalignedCount', { count: misalignedCount }) : t('timeline.aligning')}
            </span>}
            <div className="timeline-group-actions" role="group" aria-label={t('timeline.groupActions')}>
              {group.memberSlots.length > 2 && <button type="button" className="btn btn-sm" onClick={leaveGroup}>{t('timeline.leaveGroup')}</button>}
              <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirmDissolve(true)}>{t('timeline.deleteGroup')}</button>
            </div>
          </div> : <div className="timeline-setup">
            {joinableGroups.length > 0 && <SegmentedControl
              className="timeline-setup-mode" aria-label={t('timeline.selectGroup')}
              value={joinExisting ? 'join' : 'new'}
              options={[{ value: 'new', label: t('timeline.newGroup') }, { value: 'join', label: t('timeline.join') }]}
              onChange={mode => setJoinExisting(mode === 'join')}
            />}
            <label className="timeline-field"><span>{t(joinExisting ? 'timeline.selectGroup' : 'timeline.groupName')}</span>
              {joinExisting ? <select ref={node => { initialFocusRef.current = node; }} className="select" value={joinGroupId} onChange={event => setJoinGroupId(event.target.value)}>
                {joinableGroups.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select> : <input ref={node => { initialFocusRef.current = node; }} className="toolbar-input" value={name} placeholder={`G${snapshot.groups.length + 1}`} onChange={event => setName(event.target.value)} />}
            </label>
          </div>}
          {/* A clock-domain mismatch is a behavioural fallback, never a prompt: the member is
              simply reported as not following, and Advanced keeps the reason plus the offsets. */}
          {allUnavailable && !mappingRequired && <p className="timeline-notice is-warning" role="status">{t('timeline.allUnavailable')}</p>}
          <section className="timeline-members-section" aria-labelledby="timeline-members-title">
            <div className="timeline-section-heading"><h3 id="timeline-members-title">{t('timeline.views')}</h3><span>{t('timeline.selectedCount', { count: selectedSlots.length })}</span></div>
            <div className="timeline-member-list">
              {tabs.map(tab => {
                const participant = timelineCoordinator.participantForSlot(tab.id);
                const memberGroup = snapshot.groups.find(item => item.memberSlots.includes(tab.id));
                const portId = tab.kind === 'serial' ? tab.portId : tab.kind === 'plugin' ? tab.boundPortId : null;
                const port = ports.find(item => item.id === portId);
                const checked = selectedSlots.includes(tab.id);
                const unavailable = !participant;
                const member = memberBySlot.get(tab.id);
                const tone = member ? alignmentTone(member) : 'ok';
                // `!participant` is already labelled by the kind chip, so only real deviations add a chip.
                // A member that cannot follow (clock domain, availability) says so generically; the
                // machine reason stays in Advanced instead of becoming a prompt in the panel body.
                const statusLabel = !member || tone === 'ok' || tone === 'idle' || unavailable ? ''
                  : tone === 'unavailable' ? t('timeline.status.unavailable')
                  : member.status ? t(`timeline.status.${member.status}`)
                  : t('timeline.aligning');
                const statusDetail = member?.actualTimeMs != null
                  ? `${clockLabel(member.actualTimeMs)}${member.deltaMs != null ? ` (${member.deltaMs > 0 ? '+' : ''}${member.deltaMs} ms)` : ''}`
                  : undefined;
                const label = port ? formatPortDisplayLabel(port, port.id) : tab.title;
                return <label key={tab.id} className={`timeline-member-row${checked ? ' is-selected' : ''}${unavailable ? ' is-unavailable' : ''}`}>
                  <input
                    ref={group && tab.id === firstFocusableMemberTabId ? (node => { initialFocusRef.current = node; }) : undefined}
                    type="checkbox"
                    checked={checked}
                    disabled={unavailable && !originalSelection.current.includes(tab.id)}
                    onChange={event => setSelected(current => event.target.checked ? [...current, tab.id] : current.filter(id => id !== tab.id))}
                  />
                  <span className="timeline-member-name" title={label}>{label}</span>
                  <span className="timeline-member-kind" title={unavailable ? t('timeline.unsupportedView') : undefined}>{unavailable ? t('timeline.status.unsupported') : t(tab.kind === 'replay' ? 'timeline.replaySource' : 'timeline.liveSource')}</span>
                  {statusLabel && <span className={`timeline-member-status is-${tone}`} title={statusDetail}>{statusLabel}</span>}
                  {memberGroup && <span className="timeline-member-group" title={memberGroup.name}>{memberGroup.name}</span>}
                </label>;
              })}
            </div>
            <p className="timeline-note">{t('timeline.followHint')}</p>
          </section>
          {group && <details className="timeline-advanced">
            <summary><Settings2 size={14} /><span>{t('timeline.advanced')}</span><ChevronRight size={14} className="timeline-disclosure" /></summary>
            <div className="timeline-advanced-body">
              <label className="timeline-field timeline-policy-field"><span>{t('timeline.dragPolicy')}</span><select className="select" value={group.dragSyncPolicy}
                onChange={event => action(() => timelineCoordinator.setDragSyncPolicy(group.id, event.target.value as DragSyncPolicy))}>
                {(['auto', 'continuous', 'on-release'] as const).map(policy => <option key={policy} value={policy}>{t(`timeline.policy.${policy}`)}</option>)}
              </select></label>
              <section className="timeline-calibration"><h3>{t('timeline.calibration')}</h3><p className="timeline-note">{t('timeline.offsetNote')}</p>
                {mappings.map(mapping => <label className="timeline-offset-row" key={mapping.sourceId}>
                  <span title={mapping.sourceId}>{sourceLabel(mapping.sourceId)}</span><input className="toolbar-input" type="number" step="1" defaultValue={mapping.groupTimeMs - mapping.sourceTimeMs}
                    key={`${mapping.sourceId}:${mapping.sourceTimeMs}:${mapping.groupTimeMs}`} aria-label={`${t('timeline.offset')} ${sourceLabel(mapping.sourceId)}`}
                    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
                    onBlur={event => {
                      const value = Number(event.target.value);
                      if (!event.target.value.trim() || !Number.isFinite(value)) {
                        event.currentTarget.value = String(mapping.groupTimeMs - mapping.sourceTimeMs);
                        return;
                      }
                      if (value === mapping.groupTimeMs - mapping.sourceTimeMs) return;
                      action(() => timelineCoordinator.setMapping(group.id, {
                        ...mapping, sourceTimeMs: 0, groupTimeMs: value,
                        clockEpoch: group.memberSlots.map(slot => timelineCoordinator.participantForSlot(slot)).find(participant => participant?.sourceId === mapping.sourceId)?.clockEpoch,
                      }));
                    }} /><span className="timeline-unit">ms</span>
                </label>)}
                <div className="timeline-calibration-actions"><button type="button" className="btn btn-sm" onClick={alignEvent}>{t('timeline.alignEvents')}</button>
                  <button type="button" className="btn btn-sm" onClick={() => {
                    const participant = timelineCoordinator.participantForSlot(slotId);
                    const anchor = timelineCoordinator.readSlotAnchor(slotId);
                    if (!participant || !anchor) {
                      setError(t('timeline.alignHereNoAnchor'));
                      return;
                    }
                    action(() => {
                      const token = timelineCoordinator.beginNavigation(participant.participantId);
                      if (token) timelineCoordinator.endNavigation(token, anchor);
                    });
                  }}>{t('timeline.alignHere')}</button></div>
              </section>
              <section className="timeline-diagnostics"><h3>{t('timeline.results')}</h3>
                {group.members.map(member => {
                  const reasonKey = member.reason ? REASON_KEYS[member.reason] : undefined;
                  const reasonText = reasonKey ? t(reasonKey) : member.reason;
                  return <div key={member.slotId} className="timeline-result">
                    <span>{tabs.find(tab => tab.id === member.slotId)?.title ?? member.slotId}</span><span>{t(`timeline.status.${member.status ?? (member.state === 'active' ? 'loading' : 'unavailable')}`)}</span>
                    <small>{member.actualTimeMs != null ? `${clockLabel(member.actualTimeMs)} (${member.deltaMs ?? 0} ms)` : '—'}</small>
                    {reasonText && <small className="timeline-result-reason">{reasonText}</small>}
                  </div>;
                })}
              </section>
              <p className="timeline-note">{t('timeline.clockNote')}</p>
            </div>
          </details>}
          {error && <p role="alert" className="timeline-error">{error}</p>}
        </div>
        <footer className="timeline-panel-footer">
          {footerHint && <span className="timeline-footer-hint" role="status">{footerHint}</span>}
          <button type="button" className="btn" onClick={closePanel}>{t('timeline.close')}</button>
          <button type="submit" className="btn btn-primary" disabled={!selectedSlots.length || (!group && joinExisting && !joinableGroups.some(item => item.id === joinGroupId))}>{t(group ? 'timeline.saveMembers' : joinExisting ? 'timeline.join' : 'timeline.create')}</button>
        </footer>
      </form>
    </section>
    <ConfirmDialog
      open={confirmDissolve}
      title={t('timeline.deleteGroupTitle')}
      message={t('timeline.deleteGroupMessage', { name: group?.name ?? '' })}
      confirmLabel={t('confirmDialog.confirm')}
      cancelLabel={t('confirmDialog.cancel')}
      danger
      onConfirm={() => { setConfirmDissolve(false); dissolveGroup(); }}
      onCancel={() => setConfirmDissolve(false)}
    />
  </div>;
};

/** Group controls live behind the existing chain entry, never in an extra workspace toolbar. */
export const TimelineWorkspace: React.FC = () => {
  const slot = useSyncExternalStore(subscribePanel, () => panelSlot);
  return slot ? <TimelinePanel key={slot} slotId={slot} /> : null;
};
