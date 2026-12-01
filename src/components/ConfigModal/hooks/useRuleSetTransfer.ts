import { useCallback, useRef, useState } from 'react';
import { fileService } from '../../../services/tauri';
import { notifyError, notifySuccess } from '../../../stores/useToastStore';
import { buildRuleSetExportFileName } from '../../../utils/ruleSetTransfer';

interface UseRuleSetTransferOptions<T extends { id: string; name: string }> {
  filePrefix: string;
  filterName: string;
  items: readonly T[];
  disabled?: boolean;
  serialize: (set: T) => string;
  parse: (content: string, existingNames: Iterable<string>) => T;
  onImported: (set: T) => void;
}

/**
 * Shared single-flight file export/import handler for rule set pages.
 * Imports enter the page's draft via `onImported` so the user can review and
 * save through the standard revision-CAS persistence lane.
 */
export function useRuleSetTransfer<T extends { id: string; name: string }>({
  filePrefix,
  filterName,
  items,
  disabled = false,
  serialize,
  parse,
  onImported,
}: UseRuleSetTransferOptions<T>) {
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);

  const exportSet = useCallback(async (set: T): Promise<boolean> => {
    if (inFlight.current || disabled) return false;
    inFlight.current = true;
    setBusy(true);
    try {
      const saved = await fileService.pickTextFileAndWrite(serialize(set), {
        defaultFileName: buildRuleSetExportFileName(filePrefix, set.name),
        filters: [{ name: filterName, extensions: ['json'] }],
      });
      if (saved === null) return false;
      notifySuccess('ruleSetTransfer.exportSuccess');
      return true;
    } catch (error) {
      notifyError(error);
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [disabled, filePrefix, filterName, serialize]);

  const importSet = useCallback(async (): Promise<boolean> => {
    if (inFlight.current || disabled) return false;
    inFlight.current = true;
    setBusy(true);
    try {
      const content = await fileService.pickTextFileAndRead({
        filters: [{ name: filterName, extensions: ['json'] }],
      });
      if (content === null) return false;
      const imported = parse(content, items.map(item => item.name));
      onImported(imported);
      notifySuccess('ruleSetTransfer.importSuccess');
      return true;
    } catch (error) {
      notifyError(error);
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [disabled, filterName, items, onImported, parse]);

  return { busy, exportSet, importSet };
}
