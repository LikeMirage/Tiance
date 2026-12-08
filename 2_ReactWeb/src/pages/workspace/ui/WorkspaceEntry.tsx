import { lazy, useSyncExternalStore, type ComponentProps } from "react";
import { useProjectCatalog } from "../../../features/project-catalog/model/useProjectCatalog";
import { StartupSoftwareUpdatePrompt } from "../../../features/software-update/ui/StartupSoftwareUpdatePrompt";
import { StartupAnnouncementPrompt } from "../../../features/announcements/ui/StartupAnnouncementPrompt";
import { isTianceWebOrigin } from "../../../services/http/relayReads";

const DesktopWorkspace = lazy(() => import("./WorkspacePage").then(module => ({ default: module.WorkspacePage })));
const CompactWorkspace = lazy(() => import("./CompactWorkspace"));

// Keep the same chat mounted when the phone rotates or its keyboard opens.
const phoneViewport = "(pointer: coarse) and (max-width: 760px), (pointer: coarse) and (max-width: 1100px) and (max-height: 600px)";
function subscribeViewport(notify: () => void) {
  const media = window.matchMedia(phoneViewport);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
}
export function useCompactWorkspace() {
  return useSyncExternalStore(subscribeViewport, () => window.matchMedia(phoneViewport).matches);
}

export function WorkspaceEntry({ compact, ...props }: Omit<ComponentProps<typeof DesktopWorkspace>, "projectCatalog"> & { compact: boolean }) {
  const catalog = useProjectCatalog();
  return <>
    {compact ? <CompactWorkspace catalog={catalog} themeControl={props.themeControl} /> : <DesktopWorkspace projectCatalog={catalog} {...props} />}
    {(!isTianceWebOrigin() || catalog.state !== "loading") && <>
      <StartupAnnouncementPrompt />
      <StartupSoftwareUpdatePrompt />
    </>}
  </>;
}
