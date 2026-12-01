import { useEffect, useState, useSyncExternalStore } from "react";

// Manual disclosures belong to this frontend window, across sidebar remounts.
let manualIds: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const snapshot = () => manualIds;
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useProjectListExpansion(activeProjectId: string | null, activeSessionId: string | null) {
  const manual = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [automaticId, setAutomaticId] = useState<string | null>(activeSessionId ? activeProjectId : null);
  useEffect(() => {
    setAutomaticId(previous => activeSessionId || previous === activeProjectId ? activeProjectId : null);
  }, [activeProjectId, activeSessionId]);

  const isExpanded = (id: string) => manual.has(id) || (id === activeProjectId && id === automaticId);
  const toggle = (id: string) => {
    const open = isExpanded(id);
    if (id === automaticId) setAutomaticId(null);
    if (open && !manualIds.has(id)) return;
    const next = new Set(manualIds);
    if (open) next.delete(id);
    else next.add(id);
    manualIds = next;
    listeners.forEach(notify => notify());
  };
  return { isExpanded, select: setAutomaticId, toggle };
}
