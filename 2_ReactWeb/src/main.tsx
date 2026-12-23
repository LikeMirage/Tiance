import React from "react";
import ReactDOM from "react-dom/client";

import { GatewayLoginPage, GatewayUnavailablePage } from "./features/access-security/ui/GatewayLoginPage";
import { subscribeGatewayAuthenticationRequired } from "./services/security/gatewayAuthenticationEvents";
import { isTianceWebOrigin } from "./services/http/relayReads";
import { getGatewaySecurityStatus } from "./services/security/gatewaySecurity";
import { configureGatewaySession, stopGatewaySession } from "./services/security/gatewaySessionLifecycle";
import { trackRelaySessionActivity } from "./services/security/relaySessionActivity";
import { getActiveThemeWithTimeout } from "./services/theme";
import { getWorkspaceLayoutPreferencesWithTimeout } from "./services/workspace/workspaceLayoutPreferences";
import type { WorkspaceLayoutPreferences } from "./entities/workspace/model/workspaceLayoutPreferences";
import {
  dismissFrontendBootPlaceholder,
  markFrontendStartup,
} from "./shared/model/startup-timing/startupTiming";
import { applyTheme, type ThemeDefinition } from "./shared/theme";
import "./shared/styles/globals.css";

window.dispatchEvent(new Event("tiance:entry-ready"));
markFrontendStartup("frontend: main module ready");

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("Root element #root was not found.");
}

const root = ReactDOM.createRoot(rootElement);
const bootCover = document.getElementById("tiance-boot-placeholder");
markFrontendStartup("frontend: react root created");

let bootstrapRevision = 0;
let authenticationRefreshScheduled = false;
let trackingRelayActivity = false;

if (isTianceWebOrigin()) {
  // Presence also covers password-free workspaces and the lock screen.
  let pending: AbortController | null = null;
  let timer: number | undefined;
  const checkPresence = async () => {
    if (pending) return;
    window.clearTimeout(timer);
    const controller = new AbortController();
    pending = controller;
    const timeout = window.setTimeout(() => controller.abort(), 45_000);
    const started = Date.now();
    let delay = 3000;
    try {
      const response = await fetch("/_tiance/session?wait=1", {
        credentials: "same-origin", cache: "no-store", signal: controller.signal,
      });
      if ([401, 403, 404].includes(response.status)) {
        const replaced = response.headers.get("X-Tiance-Access-Ended") === "replaced";
        if (replaced) {
          try { sessionStorage.setItem("tiance-replaced-notice", "1"); } catch { /* Storage can be disabled. */ }
          window.location.reload();
        } else {
          window.location.replace("/_tiance/access-ended");
        }
        return;
      }
      if (response.ok) delay = Math.max(0, 35_000 - (Date.now() - started));
    } catch { /* A transient network failure leaves the current page in place. */ }
    finally { pending = null; window.clearTimeout(timeout); }
    timer = window.setTimeout(checkPresence, delay);
  };
  void checkPresence();
  window.addEventListener("pageshow", checkPresence);
  window.addEventListener("focus", checkPresence);
}

subscribeGatewayAuthenticationRequired(scheduleAuthenticationRefresh);
requestReactAppBootstrap();

function scheduleAuthenticationRefresh() {
  if (authenticationRefreshScheduled) return;
  authenticationRefreshScheduled = true;
  window.queueMicrotask(() => {
    authenticationRefreshScheduled = false;
    requestReactAppBootstrap();
  });
}

function requestReactAppBootstrap(afterLogin = false) {
  if (afterLogin && bootCover && !bootCover.isConnected) document.body.append(bootCover);
  bootstrapRevision += 1;
  void bootstrapReactApp(root, bootstrapRevision, afterLogin);
}

async function bootstrapReactApp(root: ReactDOM.Root, revision: number, afterLogin: boolean) {
  let securityStatus;
  try {
    securityStatus = await getGatewaySecurityStatus();
  } catch (error) {
    if (revision !== bootstrapRevision) return;
    console.warn("Failed to read gateway security status.", error);
    dismissFrontendBootPlaceholder();
    root.render(
      <React.StrictMode>
        <GatewayUnavailablePage onRetry={() => requestReactAppBootstrap()} />
      </React.StrictMode>,
    );
    return;
  }
  if (revision !== bootstrapRevision) return;
  if (!securityStatus.authenticated) {
    stopGatewaySession();
    dismissFrontendBootPlaceholder();
    root.render(
      <React.StrictMode>
        <GatewayLoginPage key={revision} sessionMissing={afterLogin} onAuthenticated={() => requestReactAppBootstrap(true)} />
      </React.StrictMode>,
    );
    return;
  }
  void configureGatewaySession(securityStatus.session_kind);
  const remote = isTianceWebOrigin();
  if (remote && !trackingRelayActivity) {
    trackingRelayActivity = true;
    trackRelaySessionActivity();
  }
  const preferenceTimeout = remote ? 12_000 : undefined;
  const app = import("./app/App");
  const theme = loadStartupTheme(preferenceTimeout);
  const layout = loadStartupWorkspaceLayoutPreferences(preferenceTimeout);
  const workspace = await Promise.all([
    app,
    remote ? null : theme,
    remote ? null : layout,
  ]).catch((error) => {
    console.warn("Failed to load workspace.", error);
    return null;
  });

  if (revision !== bootstrapRevision) return;
  if (!workspace) {
    dismissFrontendBootPlaceholder();
    root.render(<GatewayUnavailablePage workspace onRetry={() => window.location.reload()} />);
    return;
  }
  const [{ App }, initialTheme, initialWorkspaceLayoutPreferences] = workspace;
  if (initialTheme) applyTheme(initialTheme);

  root.render(
    <React.StrictMode>
      <App
        desktopSession={securityStatus.can_manage_security}
        initialTheme={initialTheme}
        initialWorkspaceLayoutPreferences={initialWorkspaceLayoutPreferences}
        pendingTheme={remote ? theme : undefined}
        pendingLayout={remote ? layout : undefined}
      />
    </React.StrictMode>,
  );
  markFrontendStartup("frontend: react render scheduled");
}

async function loadStartupTheme(timeoutMs?: number): Promise<ThemeDefinition | null> {
  markFrontendStartup("frontend: startup theme load started");
  try {
    const theme = await getActiveThemeWithTimeout(timeoutMs);
    markFrontendStartup("frontend: startup theme loaded");
    return theme;
  } catch (error) {
    console.warn("Failed to load startup theme.", error);
    markFrontendStartup("frontend: startup theme load failed");
    return null;
  }
}

async function loadStartupWorkspaceLayoutPreferences(timeoutMs?: number): Promise<WorkspaceLayoutPreferences | null> {
  markFrontendStartup("frontend: startup workspace layout load started");
  try {
    const preferences = await getWorkspaceLayoutPreferencesWithTimeout(timeoutMs);
    markFrontendStartup("frontend: startup workspace layout loaded");
    return preferences;
  } catch (error) {
    console.warn("Failed to load startup workspace layout preferences.", error);
    markFrontendStartup("frontend: startup workspace layout load failed");
    return null;
  }
}
