import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";

type SelectProjectSession = (projectId: string, sessionId: string) => Promise<boolean>;
type WorkspaceNavigation = {
  openGithubSettings: () => void;
  selectProjectSession: SelectProjectSession;
  registerSessionSelection: (select: SelectProjectSession) => () => void;
};

const WorkspaceNavigationContext = createContext<WorkspaceNavigation | null>(null);

export function WorkspaceNavigationProvider({
  children,
  value,
}: {
  children: ReactNode;
  value: Pick<WorkspaceNavigation, "openGithubSettings">;
}) {
  const activeSelection = useRef<SelectProjectSession | null>(null);
  const navigation = useMemo<WorkspaceNavigation>(() => ({
    ...value,
    selectProjectSession: (projectId, sessionId) =>
      activeSelection.current?.(projectId, sessionId) ?? Promise.resolve(false),
    registerSessionSelection(select) {
      activeSelection.current = select;
      return () => {
        if (activeSelection.current === select) activeSelection.current = null;
      };
    },
  }), [value]);
  return (
    <WorkspaceNavigationContext.Provider value={navigation}>
      {children}
    </WorkspaceNavigationContext.Provider>
  );
}

export function useActiveProjectSessionSelection(isActive: boolean, select: SelectProjectSession) {
  const { registerSessionSelection } = useWorkspaceNavigation();
  useLayoutEffect(() => {
    if (isActive) return registerSessionSelection(select);
  }, [isActive, registerSessionSelection, select]);
}

export function useWorkspaceNavigation() {
  const navigation = useContext(WorkspaceNavigationContext);
  if (!navigation) {
    throw new Error("Workspace navigation is unavailable.");
  }
  return navigation;
}
