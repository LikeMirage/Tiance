import { CaretRight } from "@phosphor-icons/react";
import type { CSSProperties } from "react";
import { useI18n } from "../../../shared/i18n";

type SessionDepthStyle = CSSProperties & { "--project-overview-session-indent": string };

export function sessionGroupIndent(depth: number): SessionDepthStyle {
  return { "--project-overview-session-indent": `${depth * 12}px` };
}

export function SessionGroupHeader({
  count,
  depth,
  expanded,
  label,
  onToggle,
}: {
  count?: number;
  depth: number;
  expanded: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      className="project-category-overview__session-group"
      type="button"
      aria-expanded={expanded}
      style={sessionGroupIndent(depth)}
      onClick={onToggle}
    >
      <span className="project-category-overview__session-group-label">
        <CaretRight className="sliding-rows__caret" size={12} weight="bold" aria-hidden="true" />
        <span>{label}</span>
      </span>
      {count !== undefined && <span>{count}</span>}
    </button>
  );
}

export function EmptySessionGroup({ depth }: { depth: number }) {
  const { t } = useI18n();
  return (
    <div className="project-category-overview__session-group-empty" style={sessionGroupIndent(depth)}>
      {t("projectOverview.card.emptySessionGroup")}
    </div>
  );
}
