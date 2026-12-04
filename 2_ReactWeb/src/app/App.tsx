import { Suspense, useEffect } from "react";

import { I18nProvider } from "@/shared/i18n";

import { useAppTheme } from "./model/useAppTheme";
import { useBrowserShellGuards } from "./model/useBrowserShellGuards";
import { WorkspaceErrorBoundary } from "./ui/WorkspaceErrorBoundary";
import { DesktopShellProvider } from "../features/desktop-shell/model/useDesktopShell";
import { BrowserFileExplorer } from "../features/server-directory-picker/ui/BrowserFileExplorer";
import { StartupSoftwareUpdatePrompt } from "../features/software-update/ui/StartupSoftwareUpdatePrompt";
import { StartupAnnouncementPrompt } from "../features/announcements/ui/StartupAnnouncementPrompt";
import { revealDesktopShellWindow } from "../features/desktop-shell/model/desktopShellStore";
import { WorkspaceEntry, useCompactWorkspace } from "../pages/workspace/ui/WorkspaceEntry";
import {
  dismissFrontendBootPlaceholder,
  markFrontendStartup,
} from "../shared/model/startup-timing/startupTiming";
import { AppFrame } from "../widgets/app-frame/ui/AppFrame";
import type { WorkspaceLayoutPreferences } from "../entities/workspace/model/workspaceLayoutPreferences";
import type { ThemeDefinition } from "../shared/theme";

const DESKTOP_REVEAL_RETRY_DELAY_MS = 100;
const DESKTOP_REVEAL_RETRY_LIMIT = 80;

type AppProps = {
  desktopSession?: boolean;
  initialWorkspaceLayoutPreferences: WorkspaceLayoutPreferences | null;
  initialTheme: ThemeDefinition | null;
  pendingTheme?: Promise<ThemeDefinition | null>;
  pendingLayout?: Promise<WorkspaceLayoutPreferences | null>;
};

export function App({
  desktopSession = false,
  initialTheme,
  initialWorkspaceLayoutPreferences,
  pendingTheme,
  pendingLayout,
}: AppProps) {
  const compact = useCompactWorkspace() && !desktopSession;
  useBrowserShellGuards();
  const themeControl = useAppTheme({
    initialTheme,
    loadOnMount: initialTheme === null,
    pendingTheme,
  });

  useEffect(() => {
    markFrontendStartup("frontend: App mounted");
  }, []);

  useEffect(() => {
    if (pendingTheme || themeControl.isBootstrapping) {
      return;
    }

    let cancelled = false;
    let revealed = false;
    let retryCount = 0;
    let revealTimerId = 0;

    const removeReadyListeners = () => {
      window.removeEventListener("pywebviewready", requestReveal);
      document.removeEventListener("pywebviewready", requestReveal as EventListener);
    };

    const clearRevealTimer = () => {
      window.clearTimeout(revealTimerId);
      revealTimerId = 0;
    };

    const tryReveal = async () => {
      if (cancelled || revealed) {
        return;
      }

      try {
        const didReveal = await revealDesktopShellWindow();
        if (cancelled) {
          return;
        }

        if (!didReveal) {
          scheduleRevealRetry();
          return;
        }

        revealed = true;
        clearRevealTimer();
        removeReadyListeners();
        markFrontendStartup("frontend: desktop window reveal requested");
      } catch {
        scheduleRevealRetry();
      }
    };

    function scheduleRevealRetry() {
      if (cancelled || revealed || retryCount >= DESKTOP_REVEAL_RETRY_LIMIT) {
        return;
      }

      retryCount += 1;
      clearRevealTimer();
      revealTimerId = window.setTimeout(() => {
        void tryReveal();
      }, DESKTOP_REVEAL_RETRY_DELAY_MS);
    }

    function requestReveal() {
      void tryReveal();
    }

    window.addEventListener("pywebviewready", requestReveal);
    document.addEventListener("pywebviewready", requestReveal as EventListener);
    requestReveal();

    return () => {
      cancelled = true;
      removeReadyListeners();
      clearRevealTimer();
    };
  }, [pendingTheme, themeControl.isBootstrapping]);

  return (
    <I18nProvider>
      <WorkspaceErrorBoundary>
        <DesktopShellProvider>
          <AppFrame compact={compact}>
            <Suspense fallback={null}>
              <WorkspaceEntry
                compact={compact}
                initialLayoutPreferences={initialWorkspaceLayoutPreferences}
                pendingLayout={pendingLayout}
                themeControl={themeControl}
              />
              <FrontendBootHandoff ready={!themeControl.isBootstrapping} />
            </Suspense>
            <StartupAnnouncementPrompt />
            <StartupSoftwareUpdatePrompt />
            <BrowserFileExplorer />
          </AppFrame>
        </DesktopShellProvider>
      </WorkspaceErrorBoundary>
    </I18nProvider>
  );
}

function FrontendBootHandoff({ ready }: { ready: boolean }) {
  // Mount inside I18nProvider/AppFrame: the localized shell must exist before
  // removing the launch cover. Catalog requests own their local loading/errors.
  useEffect(() => {
    if (!ready) return;
    let secondFrame = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      markFrontendStartup("frontend: workspace handoff first frame");
      secondFrame = window.requestAnimationFrame(() => {
        markFrontendStartup("frontend: App handoff frame");
        dismissFrontendBootPlaceholder();
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
    };
  }, [ready]);
  return null;
}
