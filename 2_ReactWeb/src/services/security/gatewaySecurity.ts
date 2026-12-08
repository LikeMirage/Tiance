import { env } from "../../shared/config/env";
import { fetchJson } from "../http/httpClient";
import { isTianceWebOrigin } from "../http/relayReads";
import { androidNavigation } from "../desktop/androidNavigation";
import { notifyGatewayAuthenticationRequired } from "./gatewayAuthenticationEvents";
import { configureGatewaySession, type GatewaySessionKind } from "./gatewaySessionLifecycle";

export type GatewaySecurityStatus = {
  password_configured: boolean;
  local_bypass_enabled: boolean;
  local_bypass_active: boolean;
  authenticated: boolean;
  client_name?: string;
  can_manage_security: boolean;
  lan_tls_unavailable: boolean;
  session_kind: GatewaySessionKind;
  https_enabled: boolean;
  https_port: number;
  certificate_path: string;
  restart_required: boolean;
};

export async function getGatewaySecurityStatus(signal?: AbortSignal) {
  const status = await fetchJson<GatewaySecurityStatus>("/gateway/security/status", { signal });
  if (status.authenticated && status.client_name) androidNavigation()?.postMessage("name:" + status.client_name);
  return status;
}

export function loginGateway(password: string) {
  return fetchJson<{ authenticated: true }>("/gateway/security/login", {
    body: JSON.stringify({ password }),
    method: "POST",
  });
}

export async function logoutGateway() {
  const result = await fetchJson<{ authenticated: false }>("/gateway/security/logout", { method: "POST" });
  if (isTianceWebOrigin()) window.location.replace("/_tiance/access-ended");
  else notifyGatewayAuthenticationRequired();
  return result;
}

export async function updateGatewayPassword(currentPassword: string | null, newPassword: string) {
  const result = await fetchJson<{ password_configured: true }>("/gateway/security/password", {
    body: JSON.stringify({ currentPassword, newPassword }),
    method: "PUT",
  });
  await configureGatewaySession((await getGatewaySecurityStatus()).session_kind);
  return result;
}

export async function removeGatewayPassword(currentPassword: string) {
  const result = await fetchJson<{ password_configured: false }>("/gateway/security/password", {
    body: JSON.stringify({ currentPassword }),
    method: "DELETE",
  });
  await configureGatewaySession("none");
  return result;
}

export async function saveGatewaySecuritySettings(settings: { localBypassEnabled: boolean } | {
  httpsEnabled: boolean;
  httpsPort: number;
  certificatePath: string;
  certificatePassword: string | null;
}) {
  await fetchJson<{ restart_required: boolean }>("/gateway/security/settings", {
    body: JSON.stringify(settings),
    method: "PUT",
  });
  const status = await getGatewaySecurityStatus();
  await configureGatewaySession(status.session_kind);
  if (!status.authenticated) notifyGatewayAuthenticationRequired();
  return status;
}

export async function revokeGatewaySessions() {
  const result = await fetchJson<{ revoked: true }>("/gateway/security/sessions/revoke", { method: "POST" });
  notifyGatewayAuthenticationRequired();
  return result;
}

export function gatewaySecurityStatusUrl() {
  return `${env.apiBaseUrl}/gateway/security/status`;
}
