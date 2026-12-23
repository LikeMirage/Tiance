import { useEffect, useId } from "react";
import { CheckCircle, FloppyDisk, GithubLogo, WarningCircle } from "@phosphor-icons/react";

import { useI18n } from "../../../shared/i18n";
import type { ConnectionPoolSettings, NetworkSettings } from "../../../services/network/networkSettings";
import { useNetworkSettings } from "../model/useNetworkSettings";
import { OptionSelect } from "@/shared/ui/option-select/OptionSelect";

import "./network-settings.css";

type NetworkSettingsPanelProps = {
  onReady?: () => void;
};

export function NetworkSettingsPanel({ onReady }: NetworkSettingsPanelProps) {
  const { t } = useI18n();
  const settings = useNetworkSettings();
  const connectionModeLabelId = useId();
  const proxySchemeLabelId = useId();

  useEffect(() => {
    onReady?.();
  }, [onReady]);

  if (settings.isLoading || !settings.draft) {
    return (
      <div className="network-settings">
        <div className="network-settings__loading" role="status">
          {t("networkSettings.loading")}
        </div>
      </div>
    );
  }

  const draft = settings.draft;
  const pool = draft.connection_pool;
  const poolInvalid = pool && (
    !validCapacity(pool.max_connections, pool.max_keepalive_connections)
    || !validCapacity(pool.long_poll_max_connections, pool.long_poll_max_keepalive_connections)
    || pool.keepalive_expiry_seconds < 0 || pool.pool_timeout_seconds < 0
  );
  const isCustomProxy = draft.connection_mode === "custom_proxy";
  const isFixedPort = draft.backend_port_mode === "fixed";

  return (
    <div className="network-settings">
      <header className="network-settings__head">
        <h2 className="network-settings__title">{t("networkSettings.title")}</h2>
        <div className="network-settings__actions">
          <button
            className="network-settings__button"
            type="button"
            disabled={!settings.canEdit || settings.isSaving}
            onClick={settings.reset}
          >
            {t("networkSettings.reset")}
          </button>
          <button
            className="network-settings__button network-settings__button--primary"
            type="button"
            disabled={!settings.canEdit || !settings.hasChanges || settings.isSaving || poolInvalid}
            onClick={() => void settings.save()}
          >
            <FloppyDisk size={16} aria-hidden="true" />
            {settings.isSaving
              ? t("networkSettings.saving")
              : t("networkSettings.save")}
          </button>
        </div>
      </header>

      {settings.error ? (
        <div className="network-settings__error" role="alert">
          {settings.error}
        </div>
      ) : null}

      {!settings.canEdit && <p className="network-settings__restart-note">{t("networkSettings.desktopOnly")}</p>}
      <fieldset className="network-settings__editable" disabled={!settings.canEdit || settings.isSaving}>
      <section className="network-settings__section">
        <div className="network-settings__section-head">
          <h3>{t("networkSettings.connection.title")}</h3>
          <p>{t("networkSettings.connection.description")}</p>
        </div>
        <div className="network-settings__field network-settings__field--wide">
          <span id={connectionModeLabelId}>{t("networkSettings.connection.mode")}</span>
          <OptionSelect<NetworkSettings["connection_mode"]>
            value={draft.connection_mode}
            ariaLabelledBy={connectionModeLabelId}
            disabled={!settings.canEdit || settings.isSaving}
            variant="integrated-overlay"
            showSelectedOption
            onChange={(value) => settings.updateSetting("connection_mode", value)}
            options={[
              { value: "system", label: t("networkSettings.connection.system") },
              { value: "direct", label: t("networkSettings.connection.direct") },
              { value: "custom_proxy", label: t("networkSettings.connection.custom") },
            ]}
          />
        </div>
        {isCustomProxy ? (
          <div className="network-settings__grid network-settings__grid--proxy">
            <div className="network-settings__field">
              <span id={proxySchemeLabelId}>{t("networkSettings.connection.scheme")}</span>
              <OptionSelect<NetworkSettings["proxy_scheme"]>
                value={draft.proxy_scheme}
                ariaLabelledBy={proxySchemeLabelId}
                disabled={!settings.canEdit || settings.isSaving}
                variant="integrated-overlay"
                showSelectedOption
                onChange={(value) => settings.updateSetting("proxy_scheme", value)}
                options={[
                  { value: "http", label: "HTTP" },
                  { value: "https", label: "HTTPS" },
                  { value: "socks5", label: "SOCKS5" },
                ]}
              />
            </div>
            <TextField
              label={t("networkSettings.connection.host")}
              value={draft.proxy_host}
              onChange={(value) => settings.updateSetting("proxy_host", value)}
            />
            <NumberField
              label={t("networkSettings.connection.port")}
              min={1}
              max={65535}
              value={draft.proxy_port}
              onChange={(value) => settings.updateSetting("proxy_port", value)}
            />
          </div>
        ) : null}
      </section>

      <section className="network-settings__section">
        <div className="network-settings__section-head">
          <h3>{t("networkSettings.timeout.title")}</h3>
          <p>{t("networkSettings.timeout.description")}</p>
        </div>
        <div className="network-settings__grid">
          <NumberField
            label={t("networkSettings.timeout.connect")}
            min={1}
            max={3600}
            unit={t("networkSettings.seconds")}
            value={draft.connect_timeout_seconds}
            onChange={(value) => settings.updateSetting("connect_timeout_seconds", value)}
          />
          <NumberField
            label={t("networkSettings.timeout.read")}
            min={1}
            max={3600}
            unit={t("networkSettings.seconds")}
            value={draft.read_timeout_seconds}
            onChange={(value) => settings.updateSetting("read_timeout_seconds", value)}
          />
          <NumberField
            label={t("networkSettings.timeout.stream")}
            min={1}
            max={3600}
            unit={t("networkSettings.seconds")}
            value={draft.stream_timeout_seconds}
            onChange={(value) => settings.updateSetting("stream_timeout_seconds", value)}
          />
        </div>
      </section>

      {pool && (
        <section className="network-settings__section">
          <div className="network-settings__section-head">
            <h3>{t("networkSettings.pool.title")}</h3>
            <p>{t("networkSettings.pool.description")}</p>
          </div>
          <div className="network-settings__grid">
            {poolFields.map(({ key, min, seconds }) => (
              <NumberField
                key={key}
                label={t(`networkSettings.pool.${key}`)}
                min={min}
                unit={seconds ? t("networkSettings.seconds") : undefined}
                value={pool[key]}
                onChange={(value) => settings.updateSetting("connection_pool", { ...pool, [key]: value })}
              />
            ))}
          </div>
          {poolInvalid && <div className="network-settings__error" role="alert">{t("networkSettings.pool.invalid")}</div>}
        </section>
      )}

      <section className="network-settings__section">
        <div className="network-settings__section-head">
          <h3>{t("networkSettings.localService.title")}</h3>
          <p>{t("networkSettings.localService.description")}</p>
        </div>
        <div className="network-settings__segmented" role="group">
          {(["auto", "fixed"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              className={draft.backend_port_mode === mode
                ? "network-settings__segment network-settings__segment--active"
                : "network-settings__segment"}
              aria-pressed={draft.backend_port_mode === mode}
              onClick={() => settings.updateSetting("backend_port_mode", mode)}
            >
              {t(`networkSettings.localService.${mode}`)}
            </button>
          ))}
        </div>
        {isFixedPort ? (
          <NumberField
            label={t("networkSettings.localService.port")}
            min={1}
            max={65535}
            value={draft.fixed_backend_port}
            onChange={(value) => settings.updateSetting("fixed_backend_port", value)}
          />
        ) : null}
        <p className="network-settings__restart-note">
          {t("networkSettings.localService.restart")}
        </p>
      </section>
      </fieldset>

      <section className="network-settings__section">
        <div className="network-settings__diagnostic">
          <div>
            <h3>{t("networkSettings.diagnostic.title")}</h3>
            <p>{t("networkSettings.diagnostic.description")}</p>
          </div>
          <button
            className="network-settings__button"
            type="button"
            disabled={settings.isDiagnosing || settings.hasChanges}
            title={settings.hasChanges ? t("networkSettings.diagnostic.saveFirst") : undefined}
            onClick={() => void settings.diagnoseGithub()}
          >
            <GithubLogo size={17} aria-hidden="true" />
            {settings.isDiagnosing
              ? t("networkSettings.diagnostic.testing")
              : t("networkSettings.diagnostic.test")}
          </button>
        </div>
        {settings.diagnostic ? (
          <div className={settings.diagnostic.ok
            ? "network-settings__result network-settings__result--success"
            : "network-settings__result network-settings__result--failure"}
          >
            {settings.diagnostic.ok
              ? <CheckCircle size={18} weight="fill" aria-hidden="true" />
              : <WarningCircle size={18} weight="fill" aria-hidden="true" />}
            <span>
              {settings.diagnostic.ok
                ? t("networkSettings.diagnostic.success", {
                    elapsed: settings.diagnostic.elapsed_ms,
                  })
                : t("networkSettings.diagnostic.failure", {
                    error: settings.diagnostic.error ?? "unknown",
                  })}
            </span>
          </div>
        ) : null}
      </section>
    </div>
  );
}

const poolFields: { key: keyof ConnectionPoolSettings; min: number; seconds?: boolean }[] = [
  { key: "max_connections", min: 1 },
  { key: "max_keepalive_connections", min: 0 },
  { key: "pool_timeout_seconds", min: 0, seconds: true },
  { key: "long_poll_max_connections", min: 1 },
  { key: "long_poll_max_keepalive_connections", min: 0 },
  { key: "keepalive_expiry_seconds", min: 0, seconds: true },
];

function validCapacity(total: number, idle: number) {
  return Number.isSafeInteger(total) && total >= 1 && Number.isSafeInteger(idle) && idle >= 0 && idle <= total;
}

function TextField({
  label,
  onChange,
  value,
}: {
  label: string;
  onChange: (value: string) => void;
  value: string;
}) {
  return (
    <label className="network-settings__field">
      <span>{label}</span>
      <input value={value} onChange={(event) => onChange(event.currentTarget.value)} />
    </label>
  );
}

function NumberField({
  label,
  max,
  min,
  onChange,
  unit,
  value,
}: {
  label: string;
  max?: number;
  min: number;
  onChange: (value: number) => void;
  unit?: string;
  value: number;
}) {
  return (
    <label className="network-settings__field">
      <span>{label}</span>
      <span className="network-settings__number-shell">
        <input
          type="number"
          min={min}
          max={max}
          value={value}
          onChange={(event) => {
            const next = event.currentTarget.valueAsNumber;
            if (Number.isFinite(next)) onChange(next);
          }}
        />
        {unit ? <span>{unit}</span> : null}
      </span>
    </label>
  );
}
