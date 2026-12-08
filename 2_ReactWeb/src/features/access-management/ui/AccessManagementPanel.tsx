import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy } from "@phosphor-icons/react";

import {
  getExternalAccessStatus,
  saveExternalAccess,
  type ExternalAccessStatus,
} from "../../../services/network/networkSettings";
import {
  getGatewaySecurityStatus,
  saveGatewaySecuritySettings,
  type GatewaySecurityStatus,
} from "../../../services/security/gatewaySecurity";
import { useI18n } from "../../../shared/i18n";
import { SettingsViewTabs } from "../../../shared/ui/settings-view-tabs/SettingsViewTabs";
import { AccessSwitchControl as SwitchControl } from "./AccessSwitchControl";

import "./access-management.css";
import { TelegramAccessPanel } from "../../mobile-access/ui/TelegramAccessPanel";
import { PlatformAccessPanel } from "../../mobile-access/ui/PlatformAccessPanel";
import { AccessSecurityPanel } from "../../access-security/ui/AccessSecurityPanel";
import { TianceWebPanel } from "./TianceWebPanel";

type AccessManagementPanelProps = {
  onReady?: () => void;
};

type AccessManagementView = "password" | "external" | "app" | "web" | "wechat" | "feishu" | "telegram";

const ACCESS_MANAGEMENT_VIEWS: readonly AccessManagementView[] = [
  "password",
  "web",
  "app",
  "wechat",
  "feishu",
  "telegram",
  "external",
];

export function AccessManagementPanel({ onReady }: AccessManagementPanelProps) {
  const { t } = useI18n();
  const [activeView, setActiveView] = useState<AccessManagementView>(ACCESS_MANAGEMENT_VIEWS[0]);
  const [status, setStatus] = useState<ExternalAccessStatus | null>(null);
  const [securityStatus, setSecurityStatus] = useState<GatewaySecurityStatus | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => onReady?.(), [onReady]);

  useEffect(() => {
    if (activeView !== "external") return;
    const controller = new AbortController();
    setIsLoading(true);
    setError(null);
    void Promise.allSettled([getExternalAccessStatus(controller.signal), getGatewaySecurityStatus(controller.signal)])
      .then(([access, security]) => {
        if (controller.signal.aborted) return;
        setStatus(access.status === "fulfilled" ? access.value : null);
        setSecurityStatus(security.status === "fulfilled" ? security.value : null);
        const failure = [access, security].find(result => result.status === "rejected");
        if (failure?.status === "rejected") setError(toErrorMessage(failure.reason, t("accessManagement.loadFailed")));
        setIsLoading(false);
      });
    return () => controller.abort();
  }, [activeView, attempt, t]);

  const updateEnabled = useCallback(async (enabled: boolean) => {
    if (isSaving) return;
    setIsSaving(true);
    setError(null);
    try {
      setStatus(await saveExternalAccess(enabled));
    } catch (saveError) {
      setError(toErrorMessage(saveError, t("accessManagement.saveFailed")));
    } finally {
      setIsSaving(false);
    }
  }, [isSaving, t]);

  const tabs = useMemo(() => ACCESS_MANAGEMENT_VIEWS.map((view) => ({
    id: view,
    label: t(`accessManagement.tabs.${view}`),
  })), [t]);

  return (
    <div className="access-management">
      <header className="access-management__head">
        <h2>{t("accessManagement.title")}</h2>
      </header>
      <SettingsViewTabs
        activeView={activeView}
        ariaLabel={t("accessManagement.tabsLabel")}
        onChange={setActiveView}
        tabs={tabs}
      />
      <div className="access-management__stage" key={activeView}>
        {activeView === "password" ? <AccessSecurityPanel /> : activeView === "external" ? (
          <ExternalAccessView
            error={error}
            isLoading={isLoading}
            isSaving={isSaving}
            onChange={updateEnabled}
            onRetry={() => setAttempt(value => value + 1)}
            onSecurityStatusChange={setSecurityStatus}
            securityStatus={securityStatus}
            status={status}
          />
        ) : activeView === "app" ? (
          <div className="access-management__external">
            <section className="access-management__section">
              <h3>{t("accessManagement.tabs.app")}</h3>
              <p>{t("accessManagement.app.description")}</p>
            </section>
          </div>
        ) : activeView === "web" ? <TianceWebPanel />
          : activeView === "telegram" ? <TelegramAccessPanel /> : <PlatformAccessPanel key={activeView} platform={activeView} />}
      </div>
    </div>
  );
}

function ExternalAccessView({
  error,
  isLoading,
  isSaving,
  onChange,
  onRetry,
  onSecurityStatusChange,
  securityStatus,
  status,
}: {
  error: string | null;
  isLoading: boolean;
  isSaving: boolean;
  onChange: (enabled: boolean) => void;
  onRetry: () => void;
  onSecurityStatusChange: (status: GatewaySecurityStatus) => void;
  securityStatus: GatewaySecurityStatus | null;
  status: ExternalAccessStatus | null;
}) {
  const { t } = useI18n();
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [httpsEnabled, setHttpsEnabled] = useState(false);
  const [httpsPort, setHttpsPort] = useState(18443);
  const [certificatePath, setCertificatePath] = useState("");
  const [certificatePassword, setCertificatePassword] = useState("");
  const [securitySaving, setSecuritySaving] = useState(false);
  const [securityError, setSecurityError] = useState<string | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
  }, []);
  useEffect(() => {
    if (!securityStatus) return;
    setHttpsEnabled(securityStatus.https_enabled);
    setHttpsPort(securityStatus.https_port);
    setCertificatePath(securityStatus.certificate_path);
  }, [securityStatus]);

  const saveSecurity = useCallback(async (overrides: Partial<{
    httpsEnabled: boolean;
    httpsPort: number;
    certificatePath: string;
    certificatePassword: string;
  }> = {}) => {
    if (!securityStatus?.can_manage_security) return;
    const nextSettings = {
      httpsEnabled,
      httpsPort,
      certificatePath,
      certificatePassword,
      ...overrides,
    };
    setSecuritySaving(true);
    setSecurityError(null);
    try {
      const updated = await saveGatewaySecuritySettings({
        httpsEnabled: nextSettings.httpsEnabled,
        httpsPort: nextSettings.httpsPort,
        certificatePath: nextSettings.certificatePath,
        certificatePassword: nextSettings.certificatePassword || null,
      });
      onSecurityStatusChange(updated);
      setCertificatePassword("");
    } catch (saveError) {
      setSecurityError(toErrorMessage(saveError, t("accessManagement.external.securitySaveFailed")));
    } finally { setSecuritySaving(false); }
  }, [certificatePassword, certificatePath, httpsEnabled, httpsPort, onSecurityStatusChange, securityStatus, t]);

  const copyAddress = useCallback(async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedUrl(null);
        copiedTimerRef.current = null;
      }, 300);
    } catch {
      setCopiedUrl(null);
    }
  }, []);

  if (isLoading) {
    return <div className="access-management__loading" role="status">{t("accessManagement.loading")}</div>;
  }

  return (
    <div className="access-management__external">
      {error ? <div className="access-management__error" role="alert">{error} <button type="button" onClick={onRetry}>{t("common.actions.retry")}</button></div> : null}
      <section className="access-management__section access-management__controls">
        <div className="access-management__control-row access-management__control-row--primary">
          <div className="access-management__control-copy">
            <h3>{t("accessManagement.external.enable")}</h3>
            <p>{t("accessManagement.external.enableDescription")}</p>
          </div>
          <SwitchControl
            checked={status?.configured_enabled ?? false}
            disabled={isSaving || status === null || !securityStatus?.can_manage_security}
            label={t("accessManagement.external.enable")}
            onChange={() => onChange(!(status?.configured_enabled ?? false))}
          />
        </div>

        {securityStatus ? (
          <div className="access-management__security-controls">
            <div className="access-management__security-switches">
              <div className="access-management__control-row">
                <span>{t("accessManagement.external.enableHttps")}</span>
                <SwitchControl
                  checked={httpsEnabled}
                  disabled={securitySaving || !securityStatus.can_manage_security}
                  label={t("accessManagement.external.enableHttps")}
                  onChange={() => {
                    const nextEnabled = !httpsEnabled;
                    setHttpsEnabled(nextEnabled);
                    if (!nextEnabled || certificatePath.trim()) {
                      void saveSecurity({ httpsEnabled: nextEnabled });
                    }
                  }}
                />
              </div>
            </div>
            {httpsEnabled && securityStatus.can_manage_security ? (
              <div className="access-management__https-fields">
                <label>{t("accessManagement.external.httpsPort")}<input type="number" min={1} max={65535} value={httpsPort} disabled={securitySaving} onChange={(event) => setHttpsPort(Number(event.target.value))} onBlur={() => { if (certificatePath.trim() && httpsPort !== securityStatus.https_port) void saveSecurity(); }} /></label>
                <label>{t("accessManagement.external.certificatePath")}<input value={certificatePath} disabled={securitySaving} onChange={(event) => setCertificatePath(event.target.value)} onBlur={() => { if (certificatePath.trim() && certificatePath !== securityStatus.certificate_path) void saveSecurity(); }} /></label>
                <label>{t("accessManagement.external.certificatePassword")}<input type="password" value={certificatePassword} disabled={securitySaving} placeholder={t("accessManagement.external.certificatePasswordKeep")} onChange={(event) => setCertificatePassword(event.target.value)} onBlur={() => { if (certificatePath.trim() && certificatePassword) void saveSecurity(); }} /></label>
              </div>
            ) : null}
            {securityError ? <p className="access-management__error" role="alert">{securityError}</p> : null}
            {securityStatus.lan_tls_unavailable ? <p className="access-management__error" role="alert">{t("accessManagement.external.tlsUnavailable")}</p> : null}
            {!securityStatus.can_manage_security ? <p>{t("accessSecurity.desktopOnly")}</p> : null}
            {securityStatus.restart_required ? <p className="access-management__restart">{t("accessManagement.external.restartRequired")}</p> : null}
          </div>
        ) : null}
      </section>

      {status?.restart_required ? (
        <div className="access-management__restart" role="status">
          {t("accessManagement.external.restartRequired")}
        </div>
      ) : null}

      {status ? (
        <>
          <section className="access-management__section">
            <div className="access-management__section-heading">
              <h3>{t("accessManagement.external.addresses")}</h3>
              <span className={status.effective_enabled
                ? "access-management__status access-management__status--active"
                : "access-management__status"}
              >
                {status.effective_enabled
                  ? t("accessManagement.external.active")
                  : t("accessManagement.external.inactive")}
              </span>
            </div>
            <AddressRow
              copied={copiedUrl === status.local_url}
              label={t("accessManagement.external.localAddress")}
              onCopy={copyAddress}
              url={status.local_url}
            />
            {status.access_urls.map((url) => (
              <AddressRow
                copied={copiedUrl === url}
                key={url}
                label={t("accessManagement.external.networkAddress")}
                onCopy={copyAddress}
                url={url}
              />
            ))}
            {status.access_urls.length === 0 ? (
              <p className="access-management__no-address">
                {t("accessManagement.external.noNetworkAddress")}
              </p>
            ) : null}
          </section>

          <section className="access-management__section access-management__details">
            <div>
              <span>{t("accessManagement.external.port")}</span>
              <strong>{status.port}</strong>
            </div>
            <div>
              <span>{t("accessManagement.external.listenScope")}</span>
              <strong>{status.effective_enabled
                ? t("accessManagement.external.allInterfaces")
                : t("accessManagement.external.localOnly")}</strong>
            </div>
          </section>
        </>
      ) : null}
    </div>
  );
}

function AddressRow({
  copied,
  label,
  onCopy,
  url,
}: {
  copied: boolean;
  label: string;
  onCopy: (url: string) => void;
  url: string;
}) {
  const { t } = useI18n();
  return (
    <div className="access-management__address-row">
      <span className="access-management__address-label">{label}</span>
      <code>{url}</code>
      <button
        className={copied
          ? "access-management__copy access-management__copy--copied"
          : "access-management__copy"}
        type="button"
        onClick={() => void onCopy(url)}
      >
        <Copy size={15} aria-hidden="true" />
        {t("accessManagement.external.copy")}
      </button>
    </div>
  );
}

function toErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}
