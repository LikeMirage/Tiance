import { useLayoutEffect, useRef } from "react";

import type { ProjectOverviewLayout, WorkspaceLayoutPreferenceUpdate } from "../../../entities/workspace/model/workspaceLayoutPreferences";

export function useProjectCardLayout(
  layout: ProjectOverviewLayout | null,
  onLayoutPreferenceChange: (update: WorkspaceLayoutPreferenceUpdate) => void,
) {
  const gridRef = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ element: Element; top: number } | null>(null);
  const cardLayout = layout === "cards";

  function toggleLayout() {
    const grid = gridRef.current;
    // Anchor the visible row when a different number of projects fits across.
    if (grid && grid.scrollTop > 0) {
      const top = grid.getBoundingClientRect().top;
      const element = Array.from(grid.children).find(child => child.getBoundingClientRect().bottom > top);
      if (element) anchor.current = { element, top: element.getBoundingClientRect().top };
    }
    onLayoutPreferenceChange({ projectOverviewLayout: cardLayout ? "grid" : "cards" });
  }

  useLayoutEffect(() => {
    const previous = anchor.current;
    anchor.current = null;
    const grid = gridRef.current;
    if (grid && previous && grid.contains(previous.element)) {
      grid.scrollTop += previous.element.getBoundingClientRect().top - previous.top;
    }
  }, [cardLayout]);

  return { cardLayout, gridRef, toggleLayout };
}
