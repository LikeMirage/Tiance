import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { fetchJson, HttpRequestError } from "../../../services/http/httpClient";
import { isTianceWebOrigin } from "../../../services/http/relayReads";
import { useI18n } from "../../../shared/i18n";
import { ConfirmModal } from "../../../shared/ui/confirm-modal/ConfirmModal";
import { EdgeScrollArea } from "../../../shared/ui/edge-scrollbar";
import { AccessSwitchControl } from "./AccessSwitchControl";

import { RegistrationDetails, ServiceNotice } from "./WebServiceInfo";
import { WebVisitorsPanel } from "./WebVisitorsPanel";

type WebAccess = {
  enabled: boolean;
  phase: "disabled" | "connecting" | "online" | "reconnecting" | "restore_failed" | "access_denied" | "connection_failed";
  registered: boolean;
  url: string | null;
  max_browsers: number;
  client_name: string | null;
  list_mode: "black" | "white";
  list_enabled: boolean;
};

export function TianceWebPanel() {
  const { t } = useI18n();
  const [state, setState] = useState<WebAccess | null>(null);
  const [error, setError] = useState<"" | "desktopOnly" | "unavailable">("");
  const [actionError, setActionError] = useState<"" | "saveFailed" | "copyFailed">("");
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [limitDraft, setLimitDraft] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [confirmEnable, setConfirmEnable] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const revision = useRef(0);
  const nameChanged = nameDraft !== null && nameDraft.trim() !== state?.client_name;
  const limitChanged = limitDraft !== null && limitDraft !== "" && Number(limitDraft) !== state?.max_browsers;
  useEffect(() => {
    if (saving || isTianceWebOrigin()) return;
    const controller = new AbortController();
    const version = revision.current;
    let timer: number;
    async function refresh() {
      try {
        const current = await fetchJson<WebAccess>("/gateway/web", { signal: controller.signal, cache: "no-store" });
        if (controller.signal.aborted || version !== revision.current) return;
        setState(current);
        setError("");
        if (!current.enabled) return;
      } catch (err) {
        if (controller.signal.aborted || version !== revision.current) return;
        if (err instanceof HttpRequestError && (err.status === 403 || err.status === 404)) {
          setError("desktopOnly");
          return;
        }
        setError("unavailable");
      }
      timer = window.setTimeout(refresh, 4000);
    }
    void refresh();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [saving]);

  async function configure(enabled: boolean, rotate = false) {
    if (saving) return;
    ++revision.current;
    setSaving(true);
    setCopied(false);
    setActionError("");
    try {
      setState(await fetchJson<WebAccess>("/gateway/web", {
        method: "PUT", body: JSON.stringify({ enabled, rotate }),
      }));
      if (!enabled) setNameDraft(null);
    } catch { setActionError("saveFailed"); }
    finally { setSaving(false); }
  }
  async function copy() {
    if (!state?.url) return;
    try { await navigator.clipboard.writeText(state.url); setCopied(true); setActionError(""); }
    catch { setActionError("copyFailed"); }
  }
  async function saveSetting(path: string, data: Record<string, string | number | boolean>) {
    if (saving) return;
    ++revision.current;
    setSaving(true);
    setActionError("");
    try {
      setState(await fetchJson<WebAccess>("/gateway/web/" + path, {
        method: "PUT", body: JSON.stringify(data),
      }));
      if (path === "browser-limit") setLimitDraft(null);
      if (path === "client-name") setNameDraft(null);
    } catch { setActionError("saveFailed"); }
    finally { setSaving(false); }
  }
  if (isTianceWebOrigin() || error === "desktopOnly") {
    return <div className="access-management__external"><section className="access-management__section">
      <h3>{t("accessManagement.web.enable")}</h3>
      <p>{t("accessManagement.web.desktopOnly")}</p>
    </section></div>;
  }
  return <div className="access-management__web">
    <EdgeScrollArea frameClassName="access-management__web-settings" aria-label={t("accessManagement.tabs.web")}>
        <section className="access-management__section web-settings">
          <div className="web-settings__heading">
            <div>
              <h3>{t("accessManagement.web.enable")}</h3>
              <p>{t("accessManagement.web.description")}</p>
            </div>
            <AccessSwitchControl label={t("accessManagement.web.enable")} checked={!!state?.enabled}
              disabled={saving || !state} onChange={() => state?.enabled ? void configure(false) : setConfirmEnable(true)} />
          </div>
          {error && <p className="access-management__error" role="alert">{t(`accessManagement.web.${error}`)}</p>}
          <div className="web-settings__fields">
          {state?.enabled && <form className="web-settings__field" onSubmit={e => {
            e.preventDefault(); if (nameChanged) void saveSetting("client-name", { name: nameDraft.trim() });
          }}>
            <label htmlFor="tianceweb-client-name">{t("accessManagement.web.clientName")}</label>
            <div className="web-settings__input-line">
            <input id="tianceweb-client-name" maxLength={128} value={nameDraft ?? state.client_name ?? ""}
              disabled={saving} onChange={e => setNameDraft(e.target.value)} />
            {nameChanged ? <button className="web-action web-action--accent" type="submit" disabled={saving}>{t("common.actions.save")}</button>
              : null}
            </div>
          </form>}
          <form className="web-settings__field" onSubmit={e => {
            e.preventDefault(); if (limitChanged) void saveSetting("browser-limit", { max_browsers: Number(limitDraft) });
          }}>
            <label htmlFor="tianceweb-browser-limit">{t("accessManagement.web.browserLimit")}</label>
            <div className="web-settings__input-line">
            <input id="tianceweb-browser-limit" type="number" min={0} max={2147483647} step={1} required
              value={limitDraft ?? state?.max_browsers ?? 1} disabled={saving || !state}
              onChange={e => setLimitDraft(e.target.value)} />
            {limitChanged ? <button className="web-action web-action--accent" type="submit" disabled={saving}>{t("common.actions.save")}</button>
              : null}
            </div>
          </form>
          </div>
          {actionError && <p className="access-management__error" role="alert">{t(`accessManagement.web.${actionError}`)}</p>}
        </section>
    </EdgeScrollArea>
    {state && <WebVisitorsPanel mode={state.list_mode ?? "black"} enabled={!!state.list_enabled} saving={saving}
      onPolicyChange={data => void saveSetting("ip-list", data)}
      link={<>{state.enabled ? <section className="web-share">
          <div className="access-management__share">
            {state.url && <QRCodeSVG value={state.url} size={152} marginSize={4} level="M"
              className="access-management__share-code" role="img" title={t("accessManagement.web.linkQr")} />}
            <div className="access-management__share-details">
              <div className="web-share__title">
                <h3>{t("accessManagement.web.link")}</h3>
                <span role="status" className={state.phase === "online" ? "access-management__status access-management__status--active" : "access-management__status"}>
                  {state.phase !== "disabled" && t(`accessManagement.web.${state.phase}`)}
                </span>
              </div>
              {state.url && <div className="web-settings__input-line web-share__url">
                <input readOnly aria-label={t("accessManagement.web.link")} value={state.url} onFocus={e => e.target.select()} className="access-management__web-link" />
              </div>}
              <div className="web-share__actions">
                {state.url && <button type="button" className="web-action web-action--accent" onClick={() => void copy()}>
                  {t(copied ? "accessManagement.web.copied" : "accessManagement.external.copy")}</button>}
                {state.phase === "access_denied" || state.phase === "connection_failed" ?
                  <button type="button" className="web-action" disabled={saving} onClick={() => void configure(true)}>{t("common.actions.retry")}</button> :
                  <button type="button" className="web-action" disabled={saving} onClick={() => setConfirmRotate(true)}>{t("accessManagement.web.rotate")}</button>}
              </div>
              <p>{t("accessManagement.web.shareInfo")}</p>
            </div>
          </div>
        </section> : <p>{t("accessManagement.web.linkDisabled")}</p>}
        {state.registered && <RegistrationDetails clientName={state.client_name} phase={state.phase} />}
      </>} />}
    {confirmEnable && <ConfirmModal title={t("accessManagement.web.terms")} message=""
      confirmLabel={t("accessManagement.web.agreeEnable")} cancelLabel={t("common.actions.cancel")}
      onCancel={() => setConfirmEnable(false)} onConfirm={() => { setConfirmEnable(false); void configure(true); }}>
      <ServiceNotice />
    </ConfirmModal>}
    {confirmRotate && <ConfirmModal danger title={t("accessManagement.web.rotate")} message={t("accessManagement.web.rotateConfirm")}
      confirmLabel={t("accessManagement.web.rotate")} cancelLabel={t("common.actions.cancel")} onCancel={() => setConfirmRotate(false)}
      onConfirm={() => { setConfirmRotate(false); void configure(true, true); }} />}
  </div>;
}
