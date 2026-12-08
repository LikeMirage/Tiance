import { CaretDown, CaretRight, Devices, NotePencil, SignOut, X } from "@phosphor-icons/react";
import { Fragment, useLayoutEffect, useRef, useState } from "react";

import type { ProjectKind } from "../../../entities/project/model/project";
import { resolveSelectedProjectId } from "../../../features/project-catalog/model/projectCatalogHelpers";
import type { UseProjectCatalogResult } from "../../../features/project-catalog/model/useProjectCatalog";
import { ProjectListSessions } from "../../../features/project-catalog/ui/ProjectListSessions";
import { useI18n } from "../../../shared/i18n";
import type { AppThemeControl } from "../../../shared/theme";
import { EdgeScrollArea } from "../../../shared/ui/edge-scrollbar";
import { primarySidebarItems } from "../../../widgets/hover-sidebar/model/sidebarItems";
import { HoverSidebarIcon } from "../../../widgets/hover-sidebar/ui/hoverSidebarIcons";
import { HoverSidebarThemeSelector } from "../../../widgets/hover-sidebar/ui/HoverSidebarThemeSelector";
import { getWorkspaceProjectKind } from "../model/useWorkspaceProjectCollections";
import { isTianceWebOrigin } from "../../../services/http/relayReads";
import { logoutGateway } from "../../../services/security/gatewaySecurity";
import { androidNavigation } from "../../../services/desktop/androidNavigation";

type Props = {
  catalog: UseProjectCatalogResult;
  themeControl: AppThemeControl;
  activeSessionId: string | null;
  onClose: () => void;
  onSelectFileProject?: (projectId: string) => void;
  onSelectSession: (projectId: string, sessionId: string) => Promise<boolean>;
  onCreateSession: (projectId: string) => Promise<void>;
};

export function CompactSessionNavigator({ catalog, themeControl, activeSessionId, onClose, onSelectFileProject, onSelectSession, onCreateSession }: Props) {
  const { t } = useI18n();
  const nativeNavigation = androidNavigation();
  const dialog = useRef<HTMLDialogElement>(null);
  // Browsing is local to this opening. The catalog always describes the actual chat behind the drawer.
  const [browse, setBrowse] = useState<{ categoryId: string | null; projectId: string | null } | null>(null);
  const [expanded, setExpanded] = useState<ProjectKind | null | undefined>(undefined);
  const [creating, setCreating] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const categoryId = browse ? browse.categoryId : catalog.selectedCategoryId;
  const projects = catalog.items.filter(item => item.category_id === categoryId);
  const projectId = browse ? browse.projectId : catalog.selectedProjectId;
  const project = projects.find(item => item.project_id === projectId);
  const activeKind = catalog.categories.find(item => item.category_id === categoryId)?.category_kind;
  const expandedKind = expanded === undefined ? activeKind : expanded;

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useLayoutEffect(() => {
    for (const element of dialog.current?.querySelectorAll<HTMLElement>("[data-browsed=true]") ?? []) {
      element.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [categoryId, projectId, expandedKind, catalog.state]);

  function browseCategory(id: string | null) {
    setError(null);
    setBrowse({ categoryId: id, projectId: id ? resolveSelectedProjectId(catalog.items, id, catalog.selectedProjectId) : null });
  }
  async function create() {
    if (!project || creating) return;
    setCreating(true);
    setError(null);
    try {
      await onCreateSession(project.project_id);
      if (dialog.current?.open) onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setCreating(false); }
  }

  async function logout() {
    if (loggingOut) return;
    setLoggingOut(true);
    setError(null);
    try {
      await logoutGateway();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("sidebar.logoutFailed"));
      setLoggingOut(false);
    }
  }

  return <dialog ref={dialog} className="compact-navigator" aria-labelledby="compact-navigator-title"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === dialog.current && event.clientX > dialog.current.getBoundingClientRect().right) onClose(); }}>
    <header className="compact-navigator__header">
      <h2 id="compact-navigator-title">{t("sidebar.sessionNavigator")}</h2>
      <button type="button" autoFocus onClick={onClose} aria-label={t("common.actions.close")}><X size={19} /></button>
    </header>
    {(error || catalog.error) && <div role="alert" className="ai-panel__inline-error">{error || catalog.error}
      {catalog.error && <button onClick={catalog.reload}>{t("common.actions.retry")}</button>}</div>}
    <div className="compact-navigator__columns">
      <section>
        <h3>{t("sidebar.collections")}</h3>
        <EdgeScrollArea aria-label={t("sidebar.collections")}>
          {primarySidebarItems.map(item => {
            const kind = item.id === "tools" ? "tool" : getWorkspaceProjectKind(item.id);
            if (!kind) return null;
            const categories = catalog.categories.filter(category => category.category_kind === kind);
            const open = expandedKind === kind;
            return <Fragment key={kind}>
              <button className="compact-navigator__collection" type="button" aria-expanded={open}
                onClick={() => {
                  setExpanded(open ? null : kind);
                  if (!open && activeKind !== kind) browseCategory(categories[0]?.category_id ?? null);
                }}>
                <HoverSidebarIcon iconKey={item.iconKey} /><span>{t(item.labelKey)}</span>
                {open ? <CaretDown size={11} /> : <CaretRight size={11} />}
              </button>
              {open && categories.map(category => <button key={category.category_id} type="button"
                className="compact-navigator__category" data-browsed={category.category_id === categoryId}
                aria-pressed={category.category_id === categoryId}
                onClick={() => browseCategory(category.category_id)}>{category.name}</button>)}
            </Fragment>;
          })}
        </EdgeScrollArea>
      </section>
      <section>
        <h3>{t("sidebar.projects")}</h3>
        <EdgeScrollArea aria-label={t("sidebar.projects")}>
          {projects.map(item => <button className="compact-navigator__project" type="button" key={item.project_id}
            data-browsed={item.project_id === projectId} aria-pressed={item.project_id === projectId}
            onClick={() => {
              if (onSelectFileProject) { onSelectFileProject(item.project_id); onClose(); return; }
              setError(null);
              setBrowse({ categoryId, projectId: item.project_id });
            }}>{item.name}</button>)}
          {!projects.length && catalog.state === "ready" && <p>{t("sidebar.emptyProjects")}</p>}
        </EdgeScrollArea>
      </section>
      <section>
        <h3>{t("sidebar.sessions")}
          <button type="button" disabled={!project || creating} aria-label={t("aiPanel.header.newConversation")} onClick={() => void create()}><NotePencil size={17} /></button>
        </h3>
        {project && <ProjectListSessions key={project.project_id} projectId={project.project_id}
          activeSessionId={project.project_id === catalog.selectedProjectId ? activeSessionId : null} selectActiveSession
          onSelectSession={(id, sid) => {
            onClose();
            if (!onSelectFileProject && id === catalog.selectedProjectId && sid === activeSessionId) return Promise.resolve(true);
            return onSelectSession(id, sid);
          }} />}
      </section>
    </div>
    <footer className="compact-navigator__footer">
      <HoverSidebarThemeSelector
        categories={catalog.categories.filter(category => category.category_kind === "theme")}
        themeProjects={catalog.items.filter(item => item.project_kind === "theme")}
        themeControl={themeControl} isSidebarExpanded openOnPress
      />
      {nativeNavigation && <button className="compact-navigator__footer-action" type="button"
        disabled={loggingOut} onClick={() => nativeNavigation.postMessage("devices")}>
        <Devices size={17} aria-hidden="true" />{t("sidebar.devices")}
      </button>}
      {isTianceWebOrigin() && <button className="compact-navigator__footer-action" type="button"
        disabled={loggingOut} onClick={() => void logout()}>
        <SignOut size={17} aria-hidden="true" />{t("sidebar.logout")}
      </button>}
    </footer>
  </dialog>;
}
