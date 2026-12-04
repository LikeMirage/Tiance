import { userInputEvents } from "./gatewaySessionLifecycle";

// Only a foreground visit or actual input extends the invitation cookie.
// Background subscription polling and automatic scrolling have their own lifecycle.
export function trackRelaySessionActivity() {
  const interval = 30_000;
  let lastSent = 0;
  let queued: number | undefined;

  function report() {
    window.clearTimeout(queued);
    queued = undefined;
    lastSent = Date.now();
    void fetch("/_tiance/session", {
      method: "POST", cache: "no-store", credentials: "same-origin", keepalive: true,
    }).catch(() => { /* The next interaction retries; presence handles ended sessions. */ });
  }
  function activity(event?: Event) {
    if (document.visibilityState !== "visible" || event?.isTrusted === false) return;
    const remaining = interval - (Date.now() - lastSent);
    if (remaining <= 0) report();
    else if (queued === undefined) queued = window.setTimeout(report, remaining);
  }
  for (const event of userInputEvents) window.addEventListener(event, activity, { capture: true, passive: true });
  document.addEventListener("visibilitychange", activity);
  window.addEventListener("pageshow", activity);
  window.addEventListener("pagehide", () => { if (queued !== undefined) report(); });
  activity();
}
