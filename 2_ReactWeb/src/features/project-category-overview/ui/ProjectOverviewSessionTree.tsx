import {
  CaretRight,
  Check,
  PushPin,
} from "@phosphor-icons/react";
import {
  Fragment,
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";

import { ChildSessionDirectory, folderGroup, sessionGroupKey, type ExpandableSessionGroup } from "./ChildSessionDirectory";
import { EmptySessionGroup, SessionGroupHeader } from "./SessionGroupHeader";
import { useI18n } from "../../../shared/i18n";
import { SlidingRows } from "../../../shared/ui/sliding-content/SlidingRows";
import { formatTokenCount } from "../../../shared/model/usageFormatting";
import {
  collectSessionAncestorIds,
  PROJECT_OVERVIEW_FUNCTION_SESSION_GROUPS,
  PROJECT_OVERVIEW_SESSION_GROUPS,
  type ProjectOverviewSessionGroup,
  type ProjectOverviewSessionTree,
  type ProjectOverviewSessionTreeNode,
} from "../model/projectOverviewSessionTree";
import type { ProjectOverviewSessionWithDisplayUsage } from "../model/projectOverviewUsage";
import { normalizeRuntimeStatus } from "../model/projectOverviewDisplay";
import { conversationRuntime } from "../../../entities/llm-chat/model/conversationRuntime";

const RuntimeProjectContext = createContext("");

type SessionEditingProps = {
  onCancelSessionRename?: () => void;
  onCommitSessionRename?: (nextTitle: string) => Promise<void>;
  onOpenSessionContextMenu?: (
    session: ProjectOverviewSessionWithDisplayUsage,
    position: { x: number; y: number },
  ) => boolean | void;
  renameError?: string | null;
  renamingSessionBusy?: boolean;
  renamingSessionId?: string | null;
};

type ProjectOverviewSessionTreeProps = SessionEditingProps & {
  selectActiveSession?: boolean;
  projectId: string;
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  tree: ProjectOverviewSessionTree;
};

type SessionDepthStyle = CSSProperties & {
  "--project-overview-session-indent": string;
};

const SESSION_GROUP_LABEL_KEYS = {
  branch: "projectOverview.card.branchGroup",
  child: "projectOverview.card.childSessionGroup",
  automaticNaming: "projectOverview.card.automaticNamingGroup",
  globalMemoryManagement:
    "projectOverview.card.globalMemoryManagementGroup",
  memoryCompaction: "projectOverview.card.memoryCompactionGroup",
  projectMemoryManagement:
    "projectOverview.card.projectMemoryManagementGroup",
} as const satisfies Record<
  Exclude<ProjectOverviewSessionGroup, "functional">,
  string
>;

export function ProjectOverviewSessionTreeList({
  selectActiveSession = false,
  projectId,
  activeSessionId,
  onCancelSessionRename,
  onCommitSessionRename,
  onOpenSessionContextMenu,
  onSelectSession,
  renameError,
  renamingSessionBusy,
  renamingSessionId,
  tree,
}: ProjectOverviewSessionTreeProps) {
  const [expandedSessionIds, setExpandedSessionIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [expandedGroupKeys, setExpandedGroupKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const activeSessionElementRef = useRef<HTMLDivElement | null>(null);
  const pendingRevealSessionIdRef = useRef<string | null>(null);
  const lastRevealedPath = useRef<string | null>(null);

  useEffect(() => {
    if (!activeSessionId) {
      lastRevealedPath.current = null;
      pendingRevealSessionIdRef.current = null;
      return;
    }
    const ancestors = collectSessionAncestorIds(activeSessionId, tree.parentSessionIdBySession);
    const groups: string[] = [];
    let child = activeSessionId;
    for (const parent of ancestors) {
      const group = tree.parentGroupBySession.get(child);
      if (group) {
        groups.push(sessionGroupKey(parent, group));
        const folderId = tree.folderBySession.get(child);
        if (group === "child" && folderId) {
          groups.push(sessionGroupKey(parent, folderGroup(folderId)));
        }
        if (isFunctionSessionGroup(group)) groups.push(sessionGroupKey(parent, "functional"));
      }
      child = parent;
    }
    // Refreshes of usage and runtime status must preserve manual collapses.
    const path = JSON.stringify([activeSessionId, groups]);
    if (lastRevealedPath.current === path) return;
    lastRevealedPath.current = path;
    pendingRevealSessionIdRef.current = activeSessionId;
    if (ancestors.length === 0) return;
    setExpandedSessionIds((current) => {
      if (ancestors.every((sessionId) => current.has(sessionId))) {
        return current;
      }
      const next = new Set(current);
      ancestors.forEach((sessionId) => next.add(sessionId));
      return next;
    });
    setExpandedGroupKeys(current => groups.every(group => current.has(group))
      ? current : new Set([...current, ...groups]));
  }, [
    activeSessionId,
    tree.folderBySession,
    tree.parentGroupBySession,
    tree.parentSessionIdBySession,
  ]);

  useEffect(() => {
    if (
      !activeSessionId
      || pendingRevealSessionIdRef.current !== activeSessionId
    ) {
      return undefined;
    }
    const activeElement = activeSessionElementRef.current;
    const scrollContainer = activeElement?.closest<HTMLElement>(
      ".project-category-overview__sessions, .project-list-panel__session-viewport",
    );
    if (!activeElement || !scrollContainer) return undefined;
    const sidebar = scrollContainer.closest<HTMLElement>(".workspace-projects-panel__body");
    const outerContainer = sidebar ?? scrollContainer;

    let animationFrame = 0;
    let resizeObserver: ResizeObserver | null = null;
    let disposed = false;
    let waitingForRows = false;
    const revealWhenVisible = () => {
      if (
        disposed || waitingForRows || pendingRevealSessionIdRef.current !== activeSessionId
        || scrollContainer.clientHeight <= 0
        || activeElement.closest("[inert]")
      ) {
        return;
      }
      // Both an opening ancestor and a previous project closing above it change this row's position.
      const slides = outerContainer.getAnimations({ subtree: true }).filter(animation =>
        "transitionProperty" in animation && animation.transitionProperty === "grid-template-rows");
      if (slides.length) {
        waitingForRows = true;
        void Promise.allSettled(slides.map(slide => slide.finished)).then(() => {
          waitingForRows = false;
          if (!disposed) animationFrame = window.requestAnimationFrame(revealWhenVisible);
        });
        return;
      }
      for (const viewport of sidebar ? [scrollContainer, sidebar] : [scrollContainer]) {
        const activeRect = activeElement.getBoundingClientRect();
        const containerRect = viewport.getBoundingClientRect();
        if (activeRect.top < containerRect.top) {
          viewport.scrollTop += activeRect.top - containerRect.top;
        } else if (activeRect.bottom > containerRect.bottom) {
          viewport.scrollTop += activeRect.bottom - containerRect.bottom;
        }
      }
      pendingRevealSessionIdRef.current = null;
      resizeObserver?.disconnect();
    };

    animationFrame = window.requestAnimationFrame(revealWhenVisible);
    resizeObserver = new ResizeObserver(revealWhenVisible);
    resizeObserver.observe(scrollContainer);
    return () => {
      disposed = true;
      window.cancelAnimationFrame(animationFrame);
      resizeObserver?.disconnect();
    };
  }, [activeSessionId, expandedGroupKeys, expandedSessionIds]);

  const toggleSession = (sessionId: string) => {
    setExpandedSessionIds((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      return next;
    });
  };

  const toggleGroup = (
    parentSessionId: string,
    group: ExpandableSessionGroup,
  ) => {
    const key = sessionGroupKey(parentSessionId, group);
    setExpandedGroupKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  return <RuntimeProjectContext.Provider value={projectId}>{tree.roots.map((node) => (
    <ProjectOverviewSessionTreeItem
      key={node.session.session_id}
      activeSessionId={activeSessionId}
      activeSessionElementRef={activeSessionElementRef}
      depth={0}
      expandedGroupKeys={expandedGroupKeys}
      expandedSessionIds={expandedSessionIds}
      node={node}
      onCancelSessionRename={onCancelSessionRename}
      onCommitSessionRename={onCommitSessionRename}
      onOpenSessionContextMenu={onOpenSessionContextMenu}
      onSelectSession={sessionId => {
        if (!selectActiveSession && sessionId === activeSessionId) toggleSession(sessionId);
        else onSelectSession(sessionId);
      }}
      onToggleGroup={toggleGroup}
      onToggleSession={toggleSession}
      renameError={renameError}
      renamingSessionBusy={renamingSessionBusy}
      renamingSessionId={renamingSessionId}
    />
  ))}</RuntimeProjectContext.Provider>;
}

function ProjectOverviewSessionTreeItem({
  activeSessionId,
  activeSessionElementRef,
  depth,
  expandedGroupKeys,
  expandedSessionIds,
  node,
  onCancelSessionRename,
  onCommitSessionRename,
  onOpenSessionContextMenu,
  onSelectSession,
  onToggleGroup,
  onToggleSession,
  renameError,
  renamingSessionBusy,
  renamingSessionId,
}: SessionEditingProps & {
  activeSessionId: string | null;
  activeSessionElementRef: RefObject<HTMLDivElement | null>;
  depth: number;
  expandedGroupKeys: ReadonlySet<string>;
  expandedSessionIds: ReadonlySet<string>;
  node: ProjectOverviewSessionTreeNode;
  onSelectSession: (sessionId: string) => void;
  onToggleGroup: (
    parentSessionId: string,
    group: ExpandableSessionGroup,
  ) => void;
  onToggleSession: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const projectId = useContext(RuntimeProjectContext);
  const session = node.session;
  const sessionId = session.session_id;
  const title = session.title.trim() || t("projectOverview.newConversation");
  const normalizedStatus = normalizeRuntimeStatus(session.runtime_status);
  const isActive = activeSessionId === sessionId;
  const isExpanded = expandedSessionIds.has(sessionId);
  const isRenaming = renamingSessionId === sessionId && onCancelSessionRename && onCommitSessionRename;
  const depthStyle: SessionDepthStyle = {
    "--project-overview-session-indent": `${depth * 12}px`,
  };

  return (
    <div className="sliding-row-card" data-expanded={isExpanded}>
      <div
        ref={isActive ? activeSessionElementRef : undefined}
        className={[
          "project-category-overview__session",
          depth > 0 ? "project-category-overview__session--nested" : "",
          isRenaming ? "project-category-overview__session--renaming" : "",
          `project-category-overview__session--${normalizedStatus}`,
          isActive ? "project-category-overview__session--active" : "",
        ].filter(Boolean).join(" ")}
        style={depthStyle}
        onContextMenu={(event) => {
          if (!onOpenSessionContextMenu) return;
          if (onOpenSessionContextMenu(session, { x: event.clientX, y: event.clientY }) === false) return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {isRenaming ? (
          <div className="project-category-overview__session-main">
            <SessionSequence sequenceNumber={node.displaySequence} />
            <StatusDot status={normalizedStatus} sessionId={sessionId} unread={Boolean(session.unread_reply_id)} />
            <SessionInlineRename
              busy={renamingSessionBusy ?? false}
              defaultValue={title}
              error={renameError ?? null}
              onCancel={onCancelSessionRename}
              onCommit={onCommitSessionRename}
            />
            <SessionUsage session={session} />
          </div>
        ) : (
          <button
            className="project-category-overview__session-main"
            type="button"
            aria-current={isActive ? "true" : undefined}
            aria-expanded={isExpanded}
            onClick={() => onSelectSession(sessionId)}
          >
            <SessionSequence sequenceNumber={node.displaySequence} />
            <StatusDot status={normalizedStatus} sessionId={sessionId} unread={Boolean(session.unread_reply_id)} />
            <span className="project-category-overview__session-title">
              {session.pinned ? (
                <PushPin
                  className="project-category-overview__session-pin"
                  size={12}
                  weight="fill"
                  aria-hidden="true"
                />
              ) : null}
              <span className="project-category-overview__session-title-text">
                {title}
              </span>
            </span>
            <SessionUsage session={session} />
          </button>
        )}
        <button
          className="project-category-overview__session-toggle"
          type="button"
          aria-expanded={isExpanded}
          aria-label={t(
            isExpanded
              ? "projectOverview.card.collapseSession"
              : "projectOverview.card.expandSession",
            { title },
          )}
          title={t(
            isExpanded
              ? "projectOverview.card.collapseSession"
              : "projectOverview.card.expandSession",
            { title },
          )}
          onClick={() => onToggleSession(sessionId)}
        >
          <CaretRight className="sliding-rows__caret" size={13} weight="bold" aria-hidden="true" />
        </button>
      </div>
      <SlidingRows expanded={isExpanded}>
        {() => <>
          {PROJECT_OVERVIEW_SESSION_GROUPS.map((group) => {
            const children = node.childrenByGroup[group];
            const groupExpanded = expandedGroupKeys.has(
              sessionGroupKey(sessionId, group),
            );
            const renderSession = (child: ProjectOverviewSessionTreeNode, rowDepth: number) => (
              <ProjectOverviewSessionTreeItem
                key={child.session.session_id}
                activeSessionId={activeSessionId}
                activeSessionElementRef={activeSessionElementRef}
                depth={rowDepth}
                expandedGroupKeys={expandedGroupKeys}
                expandedSessionIds={expandedSessionIds}
                node={child}
                onCancelSessionRename={onCancelSessionRename}
                onCommitSessionRename={onCommitSessionRename}
                onOpenSessionContextMenu={onOpenSessionContextMenu}
                onSelectSession={onSelectSession}
                onToggleGroup={onToggleGroup}
                onToggleSession={onToggleSession}
                renameError={renameError}
                renamingSessionBusy={renamingSessionBusy}
                renamingSessionId={renamingSessionId}
              />
            );
            if (group === "child") {
              return <ChildSessionDirectory key={group} projectId={projectId} owner={node}
                depth={depth + 1} expandedGroupKeys={expandedGroupKeys}
                onToggle={onToggleGroup} onSelectSession={onSelectSession} renderSession={renderSession} />;
            }
            return (
              <Fragment key={group}>
                <SessionGroupHeader count={children.length} depth={depth + 1} expanded={groupExpanded}
                  label={t(SESSION_GROUP_LABEL_KEYS[group])} onToggle={() => onToggleGroup(sessionId, group)} />
                <SlidingRows expanded={groupExpanded}>
                  {() => children.length ? children.map(child => renderSession(child, depth + 1))
                    : <EmptySessionGroup depth={depth + 1} />}
                </SlidingRows>
              </Fragment>
            );
          })}
          <FunctionalSessionGroups
            activeSessionElementRef={activeSessionElementRef}
            activeSessionId={activeSessionId}
            depth={depth}
            expandedGroupKeys={expandedGroupKeys}
            expandedSessionIds={expandedSessionIds}
            node={node}
            onCancelSessionRename={onCancelSessionRename}
            onCommitSessionRename={onCommitSessionRename}
            onOpenSessionContextMenu={onOpenSessionContextMenu}
            onSelectSession={onSelectSession}
            onToggleGroup={onToggleGroup}
            onToggleSession={onToggleSession}
            renameError={renameError}
            renamingSessionBusy={renamingSessionBusy}
            renamingSessionId={renamingSessionId}
          />
        </>}
      </SlidingRows>
    </div>
  );
}

function FunctionalSessionGroups({
  activeSessionElementRef,
  activeSessionId,
  depth,
  expandedGroupKeys,
  expandedSessionIds,
  node,
  onCancelSessionRename,
  onCommitSessionRename,
  onOpenSessionContextMenu,
  onSelectSession,
  onToggleGroup,
  onToggleSession,
  renameError,
  renamingSessionBusy,
  renamingSessionId,
}: SessionEditingProps & {
  activeSessionElementRef: RefObject<HTMLDivElement | null>;
  activeSessionId: string | null;
  depth: number;
  expandedGroupKeys: ReadonlySet<string>;
  expandedSessionIds: ReadonlySet<string>;
  node: ProjectOverviewSessionTreeNode;
  onSelectSession: (sessionId: string) => void;
  onToggleGroup: (
    parentSessionId: string,
    group: ExpandableSessionGroup,
  ) => void;
  onToggleSession: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const sessionId = node.session.session_id;
  const functionalExpanded = expandedGroupKeys.has(
    sessionGroupKey(sessionId, "functional"),
  );
  const count = PROJECT_OVERVIEW_FUNCTION_SESSION_GROUPS.reduce(
    (total, group) => total + node.childrenByGroup[group].length,
    0,
  );
  return (
    <>
      <SessionGroupHeader
        count={count}
        depth={depth + 1}
        expanded={functionalExpanded}
        label={t("projectOverview.card.functionalSessionGroup")}
        onToggle={() => onToggleGroup(sessionId, "functional")}
      />
      <SlidingRows expanded={functionalExpanded}>
        {() => PROJECT_OVERVIEW_FUNCTION_SESSION_GROUPS.map((group) => {
            const children = node.childrenByGroup[group];
            const expanded = expandedGroupKeys.has(
              sessionGroupKey(sessionId, group),
            );
            return (
              <Fragment key={group}>
                <SessionGroupHeader
                  count={children.length}
                  depth={depth + 2}
                  expanded={expanded}
                  label={t(SESSION_GROUP_LABEL_KEYS[group])}
                  onToggle={() => onToggleGroup(sessionId, group)}
                />
                <SlidingRows expanded={expanded}>
                  {() => children.length > 0 ? (
                    children.map((child) => (
                      <ProjectOverviewSessionTreeItem
                        key={child.session.session_id}
                        activeSessionElementRef={activeSessionElementRef}
                        activeSessionId={activeSessionId}
                        depth={depth + 2}
                        expandedGroupKeys={expandedGroupKeys}
                        expandedSessionIds={expandedSessionIds}
                        node={child}
                        onCancelSessionRename={onCancelSessionRename}
                        onCommitSessionRename={onCommitSessionRename}
                        onOpenSessionContextMenu={onOpenSessionContextMenu}
                        onSelectSession={onSelectSession}
                        onToggleGroup={onToggleGroup}
                        onToggleSession={onToggleSession}
                        renameError={renameError}
                        renamingSessionBusy={renamingSessionBusy}
                        renamingSessionId={renamingSessionId}
                      />
                    ))
                  ) : (
                    <EmptySessionGroup depth={depth + 2} />
                  )}
                </SlidingRows>
              </Fragment>
            );
          })}
      </SlidingRows>
    </>
  );
}

function isFunctionSessionGroup(
  group: ProjectOverviewSessionGroup,
): boolean {
  return PROJECT_OVERVIEW_FUNCTION_SESSION_GROUPS.includes(
    group as (typeof PROJECT_OVERVIEW_FUNCTION_SESSION_GROUPS)[number],
  );
}

function SessionSequence({ sequenceNumber }: { sequenceNumber: number }) {
  return (
    <span className="project-category-overview__session-sequence">
      {sequenceNumber}
    </span>
  );
}

function SessionUsage({
  session,
}: {
  session: ProjectOverviewSessionWithDisplayUsage;
}) {
  return (
    <span
      className="project-category-overview__session-usage"
      title={formatTokenCount(session.displayUsage.total_tokens)}
    >
      {formatTokenCount(session.displayUsage.total_tokens)}
    </span>
  );
}

function SessionInlineRename({
  busy,
  defaultValue,
  error,
  onCancel,
  onCommit,
}: {
  busy: boolean;
  defaultValue: string;
  error: string | null;
  onCancel: () => void;
  onCommit: (nextTitle: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const committingRef = useRef(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const commit = async (nextTitle: string) => {
    if (committingRef.current || busy) return;
    committingRef.current = true;
    try {
      await onCommit(nextTitle);
    } finally {
      committingRef.current = false;
    }
  };

  return (
    <span className="project-category-overview__session-rename-field">
      <span className="project-category-overview__session-rename-control">
        <input
          ref={inputRef}
          className="project-category-overview__session-rename-input"
          defaultValue={defaultValue}
          disabled={busy}
          onBlur={(event) => {
            void commit(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void commit(event.currentTarget.value);
            } else if (event.key === "Escape") {
              event.preventDefault();
              onCancel();
            }
          }}
        />
        <button
          className="project-category-overview__session-rename-save"
          type="button"
          aria-label={t("projectOverview.card.saveSessionName")}
          disabled={busy}
          onMouseDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            void commit(inputRef.current?.value ?? defaultValue);
          }}
        >
          <Check
            className="project-category-overview__session-rename-save-glyph"
            weight="bold"
          />
        </button>
      </span>
      {error ? (
        <span className="project-category-overview__session-rename-error">
          {error}
        </span>
      ) : null}
    </span>
  );
}

function StatusDot({ status, sessionId, unread }: { status: string; sessionId: string; unread: boolean }) {
  const { t } = useI18n();
  const projectId = useContext(RuntimeProjectContext);
  const dotRef = useRef<HTMLSpanElement>(null);
  const normalized = normalizeRuntimeStatus(status);
  useEffect(() => {
    if (normalized !== "running") return;
    let animation: Animation | undefined;
    const stop = conversationRuntime.subscribeOutput(projectId, sessionId, () => {
      if (!dotRef.current || animation?.playState === "running") return;
      // One finite visual pulse per burst of real output. No silence-based status timer.
      animation = dotRef.current.animate([{ opacity: 1 }, { opacity: 0.3 }, { opacity: 1 }], {
        duration: 700, easing: "ease-in-out",
      });
    });
    return () => { stop(); animation?.cancel(); };
  }, [normalized, projectId, sessionId]);
  if (unread && normalized === "idle") {
    const label = t("projectOverview.unreadReply");
    return <span className="project-category-overview__status-dot project-category-overview__status-dot--unread"
      role="img" aria-label={label} title={label}>!</span>;
  }
  return (
    <span
      ref={dotRef}
      className={`project-category-overview__status-dot project-category-overview__status-dot--${normalized}`}
      aria-hidden="true"
    />
  );
}
