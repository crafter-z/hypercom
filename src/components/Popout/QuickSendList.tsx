import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { flushSync } from 'react-dom';
import {
  ArrowDownToLine,
  ArrowUpToLine,
  Check,
  Copy,
  Files,
  FolderCog,
  Gauge,
  LayoutGrid,
  List,
  Pencil,
  Plus,
  Repeat,
  Save,
  Search,
  Send,
  SlidersHorizontal,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { hexInputError, LINE_ENDING_VALUES, lineEndingLabelKey } from '../../utils/sendUtils';
import { orderedCommands, renumberCommands } from '../../utils/commandOrder';
import {
  COMMAND_BAUD_RATE,
  createCommandStep,
  foldDelayIntoRoundGap,
  getCommandStepKind,
  isExecutableCommand,
  isSendCommand,
  runsMultipleRounds,
} from '../../utils/commandSteps';
import { notifyInfo } from '../../stores/useToastStore';
import { AfterDelayField } from '../shared/AfterDelayField';
import { useContextMenu, type ContextMenuEntry } from '../shared/ContextMenu';
import { NumericInput } from '../shared/NumericInput';
import { SegmentedControl } from '../shared/SegmentedControl';
import SortableEditorList from '../shared/SortableEditorList';
import type { LineEnding, SendCommand, SendCommandSet } from '../../types';

type DeckViewMode = 'grid' | 'list';

const VIEW_MODE_KEY = 'hypercom.quickSend.viewMode';

function loadViewMode(): DeckViewMode {
  try {
    const raw = localStorage.getItem(VIEW_MODE_KEY);
    return raw === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

function saveViewMode(view: DeckViewMode) {
  try {
    localStorage.setItem(VIEW_MODE_KEY, view);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

function commandStepSummary(command: SendCommand): string {
  switch (getCommandStepKind(command)) {
    case 'setParams':
      return `${command.baudRate ?? 0} baud`;
    default:
      return command.content;
  }
}

function commandStepKindClass(command: SendCommand): string {
  const kind = getCommandStepKind(command);
  if (kind === 'setParams') return 'is-kind-params';
  if (kind === 'unknown') return 'is-kind-unknown';
  return command.type === 'hex' ? 'is-kind-hex' : 'is-kind-str';
}

function compactLineEnding(le: LineEnding): string | null {
  switch (le) {
    case '\\r\\n':
      return 'CRLF';
    case '\\n':
      return 'LF';
    case '\\r':
      return 'CR';
    default:
      return null;
  }
}

function formatDelayCompact(delay: number | undefined): string | null {
  if (!delay || delay <= 0) return null;
  return delay >= 1000 && delay % 1000 === 0 ? `${delay / 1000}s` : `${delay}ms`;
}

function isNumericInputTarget(target: EventTarget | null): target is HTMLInputElement {
  return target instanceof HTMLInputElement && target.type === 'number';
}

function copyText(text: string) {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).then(() => notifyInfo('quickSend.copied')).catch(() => {});
  }
}

interface QuickSendListProps {
  sets: SendCommandSet[];
  active: boolean;
  selectedSet: SendCommandSet | null;
  onSelectSet: (setId: string) => void;
  flashingId: string | null;
  lastSentId?: string | null;
  onSend: (cmd: SendCommand) => void;
  onOpenSetEditor: () => void;
  ready: boolean;
  dirty: boolean;
  dirtyIds: ReadonlySet<string>;
  pending: boolean;
  saving: boolean;
  error: string | null;
  canSend: boolean;
  canControl?: boolean;
  conflict?: boolean;
  onReplaceSets: (sets: SendCommandSet[]) => void;
  onSave: () => Promise<boolean>;
  onDiscard: () => Promise<boolean>;
  onOverwriteHost?: () => Promise<boolean>;
  onReloadHost?: () => Promise<boolean>;
}

/**
 * 命令面板 · 列表视图（发送优先的命令矩阵 / 紧凑列表 + 按需切换编辑模式）。
 *
 * - 发送模式（默认）：零编辑噪点，单击命令卡片/行立即发送，支持网格/列表切换、
 *   命令集一键标签切换、`Alt+1~9` 快发与右键上下文菜单。
 * - 编辑模式（按需切换）：完整支持拖拽排序、行内修改、插入、复制、删除、
 *   波特率切速步骤、命令集管理与循环设置；仅显式保存后持久化并解锁发送。
 */
const QuickSendList: React.FC<QuickSendListProps> = ({
  active,
  sets,
  selectedSet,
  onSelectSet,
  flashingId,
  lastSentId = null,
  onSend,
  onOpenSetEditor,
  ready,
  dirty,
  dirtyIds,
  pending,
  saving,
  error,
  canSend,
  canControl = canSend,
  conflict,
  onReplaceSets,
  onSave,
  onDiscard,
  onOverwriteHost,
  onReloadHost,
}) => {
  const { t } = useTranslation();
  const contextMenu = useContextMenu();

  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [viewMode, setViewMode] = useState<DeckViewMode>(loadViewMode);
  const [manageMode, setManageMode] = useState(false);
  const [showSetManager, setShowSetManager] = useState(false);
  const [showSetSettings, setShowSetSettings] = useState(false);
  const [editingIds, setEditingIds] = useState<Record<string, boolean>>({});
  const [focusedNumericInput, setFocusedNumericInput] = useState(false);

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const setTabsRef = useRef<HTMLDivElement>(null);
  const focusCheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const commands = useMemo(() => orderedCommands(selectedSet?.commands ?? []), [selectedSet]);
  const filtered = useMemo(() => {
    const search = query.trim().toLowerCase();
    if (!search) return commands;
    return commands.filter((command) => {
      const summary = commandStepSummary(command).toLowerCase();
      return command.name.toLowerCase().includes(search) || summary.includes(search);
    });
  }, [commands, query]);

  const editable = ready && !saving;
  const draftDirty = dirty || focusedNumericInput;
  const showDraftPanel = !ready || draftDirty || pending || saving || !!error || !!conflict;
  const hasEditingCommand = commands.some((command) => editingIds[command.id]);
  const isSetDirty = !!selectedSet && dirtyIds.has(selectedSet.id);
  const sendDisabled = !active || !canSend || !ready || saving || pending || hasEditingCommand || isSetDirty;

  const handleViewModeChange = (next: DeckViewMode) => {
    setViewMode(next);
    saveViewMode(next);
    if (manageMode) {
      setManageMode(false);
      setShowSetManager(false);
      setShowSetSettings(false);
    }
  };

  const getSendDisabledReason = useCallback(
    (command: SendCommand): string | null => {
      if (!isExecutableCommand(command)) return t('editor.unknownCommandStep');
      if (!ready) return t('quickSend.status.syncing');
      if (saving) return t('editor.saving');
      if (pending) return t('quickSend.status.syncingDraft');
      if (hasEditingCommand) return t('quickSend.sendDisabledEditing');
      if (isSetDirty) return t('quickSend.sendDisabledUnsaved');
      if (!canSend) return t('quickSend.noActivePort');
      if (getCommandStepKind(command) === 'setParams' && !canControl) return t('quickSend.noActivePort');
      return null;
    },
    [t, ready, saving, pending, hasEditingCommand, isSetDirty, canSend, canControl],
  );

  const buildCommandTooltip = useCallback(
    (command: SendCommand, index: number): string => {
      const reason = getSendDisabledReason(command);
      const summary = commandStepSummary(command);
      const parts: string[] = [];
      if (command.name.trim()) parts.push(command.name.trim());
      if (summary && summary !== command.name.trim()) parts.push(summary);
      if (isSendCommand(command)) {
        const meta =
          command.type === 'hex'
            ? 'HEX'
            : `STR · ${t(lineEndingLabelKey(command.appendLineEnding, 'sendSection'))}`;
        parts.push(meta);
      } else if (getCommandStepKind(command) === 'setParams') {
        parts.push(t('sendCmdEditor.kind.setParams'));
      }
      const delayText = formatDelayCompact(command.delay);
      if (delayText) parts.push(`${t('sendCmdEditor.afterDelayLabel')}: ${delayText}`);
      if (index < 9 && !reason) parts.push(`Alt+${index + 1}`);
      if (reason) parts.push(`— ${reason}`);
      return parts.join('\n');
    },
    [getSendDisabledReason, t],
  );

  useEffect(() => {
    setCursor((value) => Math.max(0, Math.min(value, Math.max(0, filtered.length - 1))));
  }, [filtered.length]);

  useEffect(() => {
    listRef.current?.querySelector('.is-cursor')?.scrollIntoView?.({ block: 'nearest' });
  }, [cursor, filtered.length]);

  useEffect(
    () => () => {
      if (focusCheckTimerRef.current !== null) clearTimeout(focusCheckTimerRef.current);
    },
    [],
  );

  const onListFocusCapture = (event: React.FocusEvent<HTMLDivElement>) => {
    if (isNumericInputTarget(event.target)) {
      if (focusCheckTimerRef.current !== null) clearTimeout(focusCheckTimerRef.current);
      setFocusedNumericInput(true);
    }
  };

  const onListBlurCapture = (event: React.FocusEvent<HTMLDivElement>) => {
    if (!isNumericInputTarget(event.target)) return;
    if (focusCheckTimerRef.current !== null) clearTimeout(focusCheckTimerRef.current);
    // Let NumericInput commit first. The next active element also tells us whether
    // another numeric buffer is still pending inside this list.
    focusCheckTimerRef.current = setTimeout(() => {
      focusCheckTimerRef.current = null;
      const currentActive = document.activeElement;
      setFocusedNumericInput(isNumericInputTarget(currentActive) && !!listRef.current?.contains(currentActive));
    }, 0);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!active || event.defaultPrevented) return;
      const target = event.target instanceof HTMLElement ? event.target : document.activeElement;
      const inSearch = target === searchRef.current;

      // Alt+1..9 quick fire in Send Mode (even when search isn't focused).
      if (!manageMode && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        const digit = Number(event.key);
        if (digit >= 1 && digit <= 9) {
          const cmd = filtered[digit - 1];
          if (cmd && !sendDisabled && isExecutableCommand(cmd)) {
            event.preventDefault();
            setCursor(digit - 1);
            onSend(cmd);
          }
          return;
        }
      }

      if (
        !inSearch &&
        target instanceof HTMLElement &&
        target.closest('input, textarea, select, button, summary, a, [role="menu"], [contenteditable="true"]')
      ) {
        return;
      }

      if (event.key === '/' && !inSearch) {
        event.preventDefault();
        searchRef.current?.focus();
        return;
      }

      if (event.key === 'Escape') {
        if (query) {
          event.preventDefault();
          setQuery('');
        } else if (manageMode && !draftDirty && !hasEditingCommand) {
          event.preventDefault();
          setManageMode(false);
          setShowSetManager(false);
          setShowSetSettings(false);
        }
        return;
      }

      if (inSearch && event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;

      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        (!inSearch && !manageMode && viewMode === 'grid' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight'))
      ) {
        if (filtered.length === 0) return;
        event.preventDefault();
        if (inSearch) searchRef.current?.blur();
        const delta = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
        setCursor((value) => Math.max(0, Math.min(value + delta, filtered.length - 1)));
      } else if (
        event.key === 'Enter' &&
        !manageMode &&
        !sendDisabled &&
        filtered[cursor] &&
        isExecutableCommand(filtered[cursor])
      ) {
        event.preventDefault();
        onSend(filtered[cursor]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, filtered, cursor, onSend, sendDisabled, manageMode, viewMode, query, draftDirty, hasEditingCommand]);

  const saveDraft = async () => {
    // Commit a focused numeric buffer before the hook freezes edits for save.
    flushSync(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    if (await onSave()) {
      setEditingIds({});
    }
  };

  const updateSet = useCallback(
    (patch: Partial<SendCommandSet>) => {
      if (selectedSet && editable) {
        onReplaceSets(sets.map((set) => (set.id === selectedSet.id ? { ...set, ...patch } : set)));
      }
    },
    [selectedSet, editable, onReplaceSets, sets],
  );

  const updateCommand = useCallback(
    (id: string, patch: Partial<SendCommand>) => {
      updateSet({
        commands: renumberCommands(
          commands.map((command) => (command.id === id ? { ...command, ...patch } : command)),
        ),
      });
    },
    [updateSet, commands],
  );

  const renderDelayField = (command: SendCommand) => (
    <AfterDelayField
      delay={command.delay ?? 0}
      onCommit={(delay) => updateCommand(command.id, { delay })}
      isRoundFinal={commands.length > 0 && commands[commands.length - 1].id === command.id}
      loops={selectedSet ? runsMultipleRounds(selectedSet) : false}
      onFoldIntoRoundGap={() => {
        if (!selectedSet) return;
        updateSet(foldDelayIntoRoundGap(selectedSet, command.id));
      }}
    />
  );

  const insertCommand = useCallback(
    (beforeId?: string, kind: 'send' | 'setParams' = 'send') => {
      if (!selectedSet || !editable) return;
      const index = beforeId ? commands.findIndex((item) => item.id === beforeId) : commands.length;
      const defaultName =
        kind === 'setParams'
          ? t('sendCmdEditor.kind.setParams')
          : t('commandSettings.defaultCommandName', { index: commands.length + 1 });
      const command = createCommandStep(kind, crypto.randomUUID(), defaultName);
      const next = [...commands];
      next.splice(index < 0 ? next.length : index, 0, command);
      updateSet({ commands: renumberCommands(next) });
      setManageMode(true);
      setEditingIds((current) => ({ ...current, [command.id]: true }));
    },
    [selectedSet, editable, commands, t, updateSet],
  );

  const duplicateCommand = useCallback(
    (command: SendCommand) => {
      if (!selectedSet || !editable) return;
      const index = commands.findIndex((item) => item.id === command.id);
      const copy: SendCommand = {
        ...command,
        id: crypto.randomUUID(),
        name: command.name ? `${command.name} (2)` : command.name,
      };
      const next = [...commands];
      next.splice(index < 0 ? next.length : index + 1, 0, copy);
      updateSet({ commands: renumberCommands(next) });
    },
    [selectedSet, editable, commands, updateSet],
  );

  const deleteCommand = useCallback(
    (id: string) => {
      if (!selectedSet || !editable) return;
      updateSet({ commands: renumberCommands(commands.filter((item) => item.id !== id)) });
      setEditingIds((current) => {
        if (!current[id]) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
    },
    [selectedSet, editable, commands, updateSet],
  );

  const openCommandInEditMode = useCallback((id: string) => {
    setManageMode(true);
    setEditingIds((current) => ({ ...current, [id]: true }));
  }, []);

  const insertSet = useCallback(
    (beforeId?: string) => {
      if (!editable) return;
      const set: SendCommandSet = {
        id: crypto.randomUUID(),
        name: t('commandSettings.addSet'),
        commands: [],
        isLoop: false,
        loopDelay: 0,
        repeatCount: 0,
      };
      const next = [...sets];
      const index = beforeId ? sets.findIndex((item) => item.id === beforeId) : next.length;
      next.splice(index < 0 ? next.length : index, 0, set);
      onReplaceSets(next);
      onSelectSet(set.id);
    },
    [editable, t, sets, onReplaceSets, onSelectSet],
  );

  const openCommandContextMenu = (event: React.MouseEvent, command: SendCommand) => {
    const cmdIndex = commands.findIndex((item) => item.id === command.id);
    const nextId = cmdIndex >= 0 ? commands[cmdIndex + 1]?.id : undefined;
    const summary = commandStepSummary(command);
    const items: ContextMenuEntry[] = [
      {
        label: t('sendSection.sendButton'),
        icon: <Send size={13} />,
        disabled: sendDisabled || !isExecutableCommand(command),
        onClick: () => onSend(command),
      },
      {
        label: t('quickSend.copyContent'),
        icon: <Copy size={13} />,
        disabled: !summary,
        onClick: () => copyText(summary),
      },
      { type: 'separator' },
      {
        label: t('quickSend.editCommand'),
        icon: <Pencil size={13} />,
        disabled: !editable,
        onClick: () => openCommandInEditMode(command.id),
      },
      {
        label: t('quickSend.duplicateCommand'),
        icon: <Files size={13} />,
        disabled: !editable,
        onClick: () => duplicateCommand(command),
      },
      {
        label: t('editor.insertAbove'),
        icon: <ArrowUpToLine size={13} />,
        disabled: !editable,
        onClick: () => insertCommand(command.id),
      },
      {
        label: t('editor.insertBelow'),
        icon: <ArrowDownToLine size={13} />,
        disabled: !editable,
        onClick: () => insertCommand(nextId),
      },
      { type: 'separator' },
      {
        label: t('sendCmdEditor.delete'),
        icon: <Trash2 size={13} />,
        danger: true,
        disabled: !editable,
        onClick: () => deleteCommand(command.id),
      },
    ];
    contextMenu.show(event, items, command.name || summary);
  };

  const handleSetTabsWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const el = setTabsRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      el.scrollLeft += event.deltaY;
    }
  };

  return (
    <>
      {/* 1. 一键命令集标签条（单击切换命令集，无需打开下拉框） */}
      <div className="quicksend-set-bar">
        <div
          className="quicksend-set-tabs"
          ref={setTabsRef}
          onWheel={handleSetTabsWheel}
          role="tablist"
          aria-label={t('quickSend.setLabel')}
        >
          {sets.map((set) => {
            const isSelected = set.id === selectedSet?.id;
            const isDirtySet = dirtyIds.has(set.id);
            return (
              <button
                key={set.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`quicksend-set-tab${isSelected ? ' active' : ''}${isDirtySet ? ' is-dirty' : ''}`}
                title={`${set.name} (${set.commands.length})`}
                onClick={() => {
                  onSelectSet(set.id);
                  setCursor(0);
                }}
              >
                <span className="quicksend-set-tab-name">{set.name}</span>
                <span className="quicksend-set-tab-count">{set.commands.length}</span>
                {isDirtySet && <span className="quicksend-dirty-dot" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="icon-btn quicksend-set-add-btn"
          title={t('commandSettings.addSet')}
          aria-label={t('commandSettings.addSet')}
          disabled={!editable}
          onClick={() => insertSet()}
        >
          <Plus size={13} />
        </button>
      </div>

      {/* 2. 紧凑工具栏：过滤 + 视图切换（网格/列表）+ 编辑模式开关 + 设置入口 */}
      <div className="quicksend-toolbar">
        <div className="quicksend-toolbar-row">
          <div className="quicksend-search-wrap">
            <Search size={12} className="quicksend-search-icon" />
            <input
              ref={searchRef}
              className="input quicksend-search"
              placeholder={t('quickSend.searchPlaceholder')}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setCursor(0);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setQuery('');
              }}
            />
            {query ? (
              <button
                type="button"
                className="quicksend-search-clear"
                title={t('quickSend.clearSearch')}
                aria-label={t('quickSend.clearSearch')}
                onClick={() => {
                  setQuery('');
                  searchRef.current?.focus();
                }}
              >
                <X size={11} />
              </button>
            ) : (
              commands.length > 0 && (
                <span className="quicksend-count-pill">
                  {t('quickSend.commandCount', { count: commands.length })}
                </span>
              )
            )}
            {query && commands.length > 0 && (
              <span className="quicksend-count-pill is-filtered">
                {t('quickSend.filteredCount', { shown: filtered.length, total: commands.length })}
              </span>
            )}
          </div>

          <SegmentedControl
            className="quicksend-view-toggle"
            aria-label={t('quickSend.viewMode')}
            value={viewMode}
            options={[
              {
                value: 'grid',
                label: <LayoutGrid size={12} />,
                title: t('quickSend.view.grid'),
              },
              {
                value: 'list',
                label: <List size={12} />,
                title: t('quickSend.view.list'),
              },
            ]}
            onChange={handleViewModeChange}
          />

          <button
            type="button"
            className={`icon-btn quicksend-manage-btn${manageMode ? ' active' : ''}`}
            aria-pressed={manageMode}
            title={t('quickSend.manageMode')}
            aria-label={t('quickSend.manageMode')}
            onClick={() => {
              setManageMode((current) => {
                const next = !current;
                if (!next) {
                  setShowSetManager(false);
                  setShowSetSettings(false);
                  setEditingIds({});
                }
                return next;
              });
            }}
          >
            <Pencil size={12} />
          </button>

          <button
            type="button"
            className="icon-btn"
            title={t('quickSend.openConfigEditor')}
            aria-label={t('quickSend.openConfigEditor')}
            onClick={onOpenSetEditor}
          >
            <SlidersHorizontal size={12} />
          </button>
        </div>

        {/* 编辑模式子操作条（仅在编辑模式显示，完全不占用发送模式的高度） */}
        {manageMode && (
          <div className="quicksend-edit-bar">
            <div className="quicksend-edit-bar-left">
              <button
                type="button"
                className="quicksend-chip-btn"
                disabled={!editable || !selectedSet}
                onClick={() => insertCommand(undefined, 'send')}
              >
                <Plus size={11} />
                <span>{t('commandSettings.addCommandButton')}</span>
              </button>
              <button
                type="button"
                className="quicksend-chip-btn"
                disabled={!editable || !selectedSet}
                onClick={() => insertCommand(undefined, 'setParams')}
              >
                <Gauge size={11} />
                <span>{t('quickSend.addBaudStep')}</span>
              </button>
              <button
                type="button"
                className={`quicksend-chip-btn${showSetManager ? ' active' : ''}`}
                aria-expanded={showSetManager}
                onClick={() => setShowSetManager((v) => !v)}
              >
                <FolderCog size={11} />
                <span>{t('quickSend.manageSets')}</span>
              </button>
              {selectedSet && (
                <button
                  type="button"
                  className={`quicksend-chip-btn${showSetSettings ? ' active' : ''}`}
                  aria-expanded={showSetSettings}
                  onClick={() => setShowSetSettings((v) => !v)}
                >
                  <Repeat size={11} />
                  <span>{t('quickSend.setSettings')}</span>
                </button>
              )}
            </div>
            <button
              type="button"
              className="quicksend-chip-btn is-done"
              onClick={() => {
                setManageMode(false);
                setShowSetManager(false);
                setShowSetSettings(false);
                setEditingIds({});
              }}
            >
              <Check size={11} />
              <span>{t('quickSend.manageDone')}</span>
            </button>
          </div>
        )}

        {manageMode && query.trim() && (
          <div className="quicksend-sort-notice">{t('editor.clearSearchToSort')}</div>
        )}

        {showDraftPanel && (
          <div className="quicksend-draft-panel" role="region" aria-label={t('quickSend.editSet')}>
            <div className="quicksend-draft-actions">
              {!ready && <span role="status">{t('quickSend.status.syncing')}</span>}
              {ready && saving && <span role="status">{t('editor.saving')}</span>}
              {ready && !saving && pending && <span role="status">{t('quickSend.status.syncingDraft')}</span>}
              {draftDirty && ready && !saving && !pending && <span role="status">{t('editor.unsaved')}</span>}
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={!ready || saving}
                onClick={() => {
                  void saveDraft();
                }}
              >
                <Save size={12} />
                {t('editor.save')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!ready || saving || (!draftDirty && !pending)}
                onClick={() => {
                  void onDiscard().then((discarded) => {
                    if (discarded) setEditingIds({});
                  });
                }}
              >
                <Undo2 size={12} />
                {t('editor.discard')}
              </button>
            </div>
            {(error || conflict) && (
              <div className="quicksend-draft-error" role={error ? 'alert' : 'status'}>
                {error && <span>{error.startsWith('editor.') ? t(error) : error}</span>}
                {conflict && onOverwriteHost && onReloadHost && (
                  <span className="quicksend-conflict-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={saving || pending}
                      onClick={() => {
                        void onOverwriteHost();
                      }}
                    >
                      {t('editor.overwriteHostDraft')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={saving || pending}
                      onClick={() => {
                        void onReloadHost();
                      }}
                    >
                      {t('editor.reloadHostDraft')}
                    </button>
                  </span>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 3. 主工作区：发送模式（网格/紧凑列表）或 编辑模式（排序与行内编辑） */}
      <div
        className={`quicksend-list${manageMode ? ' is-manage-mode' : ''}`}
        ref={listRef}
        onFocusCapture={onListFocusCapture}
        onBlurCapture={onListBlurCapture}
      >
        {/* 编辑模式抽屉：命令集管理 & 命令集循环设置 */}
        {manageMode && showSetManager && (
          <div className="quicksend-drawer quicksend-set-manager">
            <SortableEditorList
              items={sets}
              disabled={!editable || !!query.trim()}
              onReorder={(ids) => onReplaceSets(ids.map((id) => sets.find((set) => set.id === id)!))}
              renderItem={(set, index, handle) => (
                <div className={`quicksend-set-manager-row${set.id === selectedSet?.id ? ' is-current' : ''}`}>
                  {handle}
                  <button
                    type="button"
                    className="quicksend-set-name"
                    onClick={() => onSelectSet(set.id)}
                  >
                    {set.name}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={!editable}
                    title={t('editor.insertAbove')}
                    aria-label={t('editor.insertAbove')}
                    onClick={() => insertSet(set.id)}
                  >
                    <ArrowUpToLine size={12} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={!editable}
                    title={t('editor.insertBelow')}
                    aria-label={t('editor.insertBelow')}
                    onClick={() => insertSet(sets[index + 1]?.id)}
                  >
                    <ArrowDownToLine size={12} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    disabled={!editable}
                    title={t('ruleSetAccordion.delete')}
                    aria-label={t('ruleSetAccordion.delete')}
                    onClick={() => onReplaceSets(sets.filter((item) => item.id !== set.id))}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              )}
            />
          </div>
        )}

        {manageMode && showSetSettings && selectedSet && (
          <div className="quicksend-drawer quicksend-set-settings">
            <fieldset className="quicksend-set-fields" disabled={!editable}>
              <label>
                {t('editor.name')}
                <input
                  className="input"
                  value={selectedSet.name}
                  onChange={(event) => updateSet({ name: event.target.value })}
                />
              </label>
              <label className="quicksend-loop-label">
                <input
                  type="checkbox"
                  checked={selectedSet.isLoop}
                  onChange={(event) => updateSet({ isLoop: event.target.checked })}
                />
                {t('commandSettings.loopCheckbox')}
              </label>
              <label>
                {t('commandSettings.loopDelayTooltip')}
                <NumericInput
                  className="input"
                  min={0}
                  max={3_600_000}
                  value={selectedSet.loopDelay}
                  onCommit={(loopDelay) => updateSet({ loopDelay })}
                />
              </label>
              <label title={t('commandSettings.repeatTooltip')}>
                {t('commandSettings.repeatLabel')}
                <NumericInput
                  className="input"
                  min={0}
                  max={1_000_000}
                  value={selectedSet.repeatCount}
                  onCommit={(repeatCount) => updateSet({ repeatCount })}
                />
              </label>
            </fieldset>
          </div>
        )}

        {!sets.length ? (
          <div className="quicksend-empty">
            <p>{t('quickSend.noSets')}</p>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!editable}
              onClick={() => insertSet()}
            >
              <Plus size={12} />
              {t('commandSettings.addSet')}
            </button>
          </div>
        ) : !filtered.length ? (
          <div className="quicksend-empty">
            <p>{query.trim() ? t('quickSend.noSearchResults') : t('quickSend.empty')}</p>
            {!query.trim() && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={!editable}
                onClick={() => insertCommand()}
              >
                <Plus size={12} />
                {t('commandSettings.addCommandButton')}
              </button>
            )}
          </div>
        ) : manageMode ? (
          /* ---- 编辑模式：紧凑可排序编辑列表 ---- */
          <div className="quicksend-edit-list">
            <div className="quicksend-edit-hint">{t('quickSend.editModeHint')}</div>
            <SortableEditorList
              items={filtered}
              disabled={!editable || !!query.trim()}
              onReorder={(ids) =>
                updateSet({
                  commands: renumberCommands(ids.map((id) => commands.find((command) => command.id === id)!)),
                })
              }
              renderItem={(command, _index, handle) => {
                const hexErr = isSendCommand(command) && command.type === 'hex' ? hexInputError(command.content) : null;
                const isExpanded = !!editingIds[command.id];
                const stepKind = getCommandStepKind(command);
                const orderNum = commands.findIndex((item) => item.id === command.id) + 1;
                const leTag = isSendCommand(command) && command.type !== 'hex' ? compactLineEnding(command.appendLineEnding) : null;
                return (
                  <div
                    className={`quicksend-edit-row-card ${commandStepKindClass(command)}${isExpanded ? ' is-expanded' : ''}`}
                    role="group"
                    aria-label={command.name || commandStepSummary(command)}
                  >
                    <div className="quicksend-edit-row-head">
                      {handle}
                      <span className="quicksend-edit-order">#{orderNum}</span>
                      <button
                        type="button"
                        className="quicksend-edit-summary-btn"
                        aria-expanded={isExpanded}
                        onClick={() =>
                          setEditingIds((current) => ({ ...current, [command.id]: !current[command.id] }))
                        }
                      >
                        <span className="quicksend-name">{command.name || commandStepSummary(command)}</span>
                        {!isExpanded && (
                          <span className="quicksend-edit-inline-preview">{commandStepSummary(command)}</span>
                        )}
                      </button>
                      <div className="quicksend-meta-tags">
                        {stepKind === 'setParams' ? (
                          <span className="quicksend-badge quicksend-badge-params">
                            <Gauge size={10} aria-hidden="true" />
                            {t('quickSend.baudBadge')}
                          </span>
                        ) : stepKind === 'unknown' ? (
                          <span className="quicksend-badge">{t('sendCmdEditor.kind.unknown')}</span>
                        ) : (
                          <>
                            <span className={`quicksend-badge quicksend-badge-${command.type}`}>
                              {command.type === 'hex' ? 'HEX' : 'STR'}
                            </span>
                            {leTag && <span className="quicksend-le">{leTag}</span>}
                          </>
                        )}
                      </div>
                      <div className="quicksend-edit-row-actions">
                        <button
                          type="button"
                          className={`icon-btn quicksend-edit-btn${isExpanded ? ' active' : ''}`}
                          aria-expanded={isExpanded}
                          title={t('quickSend.editCommand')}
                          aria-label={t('quickSend.editCommand')}
                          onClick={() =>
                            setEditingIds((current) => ({ ...current, [command.id]: !current[command.id] }))
                          }
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          disabled={!editable}
                          title={t('editor.insertAbove')}
                          aria-label={t('editor.insertAbove')}
                          onClick={() => insertCommand(command.id)}
                        >
                          <ArrowUpToLine size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          disabled={!editable}
                          title={t('editor.insertBelow')}
                          aria-label={t('editor.insertBelow')}
                          onClick={() =>
                            insertCommand(commands[commands.findIndex((item) => item.id === command.id) + 1]?.id)
                          }
                        >
                          <ArrowDownToLine size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          disabled={!editable}
                          title={t('quickSend.duplicateCommand')}
                          aria-label={t('quickSend.duplicateCommand')}
                          onClick={() => duplicateCommand(command)}
                        >
                          <Files size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn quicksend-delete-btn"
                          disabled={!editable}
                          title={t('sendCmdEditor.delete')}
                          aria-label={t('sendCmdEditor.delete')}
                          onClick={() => deleteCommand(command.id)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <fieldset className="quicksend-edit-form" disabled={!editable}>
                        <label>
                          {t('quickSend.namePlaceholder')}
                          <input
                            className="input quicksend-edit-input"
                            value={command.name}
                            onChange={(event) => updateCommand(command.id, { name: event.target.value })}
                          />
                        </label>
                        {isSendCommand(command) ? (
                          <>
                            <label>
                              {t('quickSend.contentPlaceholder')}
                              <textarea
                                autoFocus
                                className={`input quicksend-edit-input${hexErr !== null ? ' is-error' : ''}`}
                                aria-invalid={hexErr !== null}
                                value={command.content}
                                onChange={(event) => updateCommand(command.id, { content: event.target.value })}
                              />
                            </label>
                            {hexErr !== null && (
                              <span className="quicksend-edit-error" role="alert">
                                {t(hexErr)}
                              </span>
                            )}
                            <div className="quicksend-edit-row">
                              <select
                                className="select quicksend-edit-select"
                                aria-label={t('quickSend.format')}
                                value={command.type}
                                onChange={(event) =>
                                  updateCommand(command.id, { type: event.target.value as SendCommand['type'] })
                                }
                              >
                                <option value="string">STR</option>
                                <option value="hex">HEX</option>
                              </select>
                              <select
                                className="select quicksend-edit-select"
                                aria-label={t('quickSend.lineEnding')}
                                disabled={command.type === 'hex'}
                                value={command.appendLineEnding}
                                onChange={(event) =>
                                  updateCommand(command.id, { appendLineEnding: event.target.value as LineEnding })
                                }
                              >
                                {LINE_ENDING_VALUES.map((value) => (
                                  <option key={value} value={value}>
                                    {t(lineEndingLabelKey(value, 'sendSection'))}
                                  </option>
                                ))}
                              </select>
                              {renderDelayField(command)}
                            </div>
                          </>
                        ) : (
                          <div className="quicksend-edit-row">
                            {stepKind === 'setParams' && (
                              <>
                                <label>
                                  {t('sendCmdEditor.baudRate')}
                                  <NumericInput
                                    className="input quicksend-param-number"
                                    min={COMMAND_BAUD_RATE[0]}
                                    max={COMMAND_BAUD_RATE[1]}
                                    value={command.baudRate ?? 115200}
                                    onCommit={(baudRate) => updateCommand(command.id, { baudRate })}
                                  />
                                </label>
                                {renderDelayField(command)}
                              </>
                            )}
                            {stepKind === 'unknown' && <span role="alert">{t('editor.unknownCommandStep')}</span>}
                          </div>
                        )}
                      </fieldset>
                    )}
                  </div>
                );
              }}
            />
          </div>
        ) : viewMode === 'grid' ? (
          /* ---- 发送模式 · 高密度卡片网格（默认） ---- */
          <div className="quicksend-grid">
            {filtered.map((command, index) => {
              const stepKind = getCommandStepKind(command);
              const executable = isExecutableCommand(command);
              const disabled = sendDisabled || !executable || (stepKind === 'setParams' && !canControl);
              const summary = commandStepSummary(command);
              const displayName = command.name.trim() || summary;
              const leTag =
                isSendCommand(command) && command.type !== 'hex'
                  ? compactLineEnding(command.appendLineEnding)
                  : null;
              const delayTag = formatDelayCompact(command.delay);
              return (
                <button
                  key={command.id}
                  type="button"
                  className={`quicksend-tile ${commandStepKindClass(command)}${index === cursor ? ' is-cursor' : ''}${flashingId === command.id ? ' is-flash' : ''}${lastSentId === command.id ? ' is-last-sent' : ''}${disabled ? ' is-send-disabled' : ''}`}
                  aria-disabled={disabled || undefined}
                  aria-label={displayName}
                  title={buildCommandTooltip(command, index)}
                  onMouseEnter={() => setCursor(index)}
                  onClick={() => {
                    setCursor(index);
                    if (!disabled) onSend(command);
                  }}
                  onContextMenu={(event) => openCommandContextMenu(event, command)}
                >
                  <span className="quicksend-tile-top">
                    {index < 9 && <span className="quicksend-key-idx">{index + 1}</span>}
                    <span className="quicksend-tile-name">{displayName}</span>
                    <span className="quicksend-tile-badges">
                      {stepKind === 'setParams' ? (
                        <span className="quicksend-badge quicksend-badge-params">
                          <Gauge size={10} aria-hidden="true" />
                          {t('quickSend.baudBadge')}
                        </span>
                      ) : stepKind === 'unknown' ? (
                        <span className="quicksend-badge">{t('sendCmdEditor.kind.unknown')}</span>
                      ) : command.type === 'hex' ? (
                        <span className="quicksend-badge quicksend-badge-hex">HEX</span>
                      ) : (
                        <>
                          <span className="quicksend-badge quicksend-badge-string">STR</span>
                          {leTag && <span className="quicksend-le">{leTag}</span>}
                        </>
                      )}
                    </span>
                  </span>
                  <span className="quicksend-tile-bottom">
                    <span className="quicksend-tile-payload">{summary}</span>
                    {delayTag && <span className="quicksend-tile-delay">{delayTag}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          /* ---- 发送模式 · 超紧凑单行列表（适合超长 HEX / AT 载荷） ---- */
          <div className="quicksend-dense-list">
            {filtered.map((command, index) => {
              const stepKind = getCommandStepKind(command);
              const executable = isExecutableCommand(command);
              const disabled = sendDisabled || !executable || (stepKind === 'setParams' && !canControl);
              const summary = commandStepSummary(command);
              const displayName = command.name.trim() || summary;
              const showPayload = command.name.trim().length > 0 && summary !== command.name.trim();
              const leTag =
                isSendCommand(command) && command.type !== 'hex'
                  ? compactLineEnding(command.appendLineEnding)
                  : null;
              const delayTag = formatDelayCompact(command.delay);
              return (
                <button
                  key={command.id}
                  type="button"
                  className={`quicksend-dense-row ${commandStepKindClass(command)}${index === cursor ? ' is-cursor' : ''}${flashingId === command.id ? ' is-flash' : ''}${lastSentId === command.id ? ' is-last-sent' : ''}${disabled ? ' is-send-disabled' : ''}`}
                  aria-disabled={disabled || undefined}
                  aria-label={displayName}
                  title={buildCommandTooltip(command, index)}
                  onMouseEnter={() => setCursor(index)}
                  onClick={() => {
                    setCursor(index);
                    if (!disabled) onSend(command);
                  }}
                  onContextMenu={(event) => openCommandContextMenu(event, command)}
                >
                  <span className="quicksend-key-idx">{index < 9 ? index + 1 : '·'}</span>
                  <span className="quicksend-dense-name">{displayName}</span>
                  {showPayload && <span className="quicksend-dense-payload">{summary}</span>}
                  <span className="quicksend-dense-meta">
                    {stepKind === 'setParams' ? (
                      <span className="quicksend-badge quicksend-badge-params">
                        <Gauge size={10} aria-hidden="true" />
                        {t('quickSend.baudBadge')}
                      </span>
                    ) : stepKind === 'unknown' ? (
                      <span className="quicksend-badge">{t('sendCmdEditor.kind.unknown')}</span>
                    ) : command.type === 'hex' ? (
                      <span className="quicksend-badge quicksend-badge-hex">HEX</span>
                    ) : (
                      <>
                        <span className="quicksend-badge quicksend-badge-string">STR</span>
                        {leTag && <span className="quicksend-le">{leTag}</span>}
                      </>
                    )}
                    {delayTag && <span className="quicksend-tile-delay">{delayTag}</span>}
                    <Send size={11} className="quicksend-dense-send-icon" aria-hidden="true" />
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      {contextMenu.element}
    </>
  );
};

export default QuickSendList;
