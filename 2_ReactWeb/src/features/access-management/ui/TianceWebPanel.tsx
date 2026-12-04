import { useEffect, useRef, useState } from "react";
import { Copy } from "@phosphor-icons/react";
import { QRCodeSVG } from "qrcode.react";
import { fetchJson, HttpRequestError } from "../../../services/http/httpClient";
import { isTianceWebOrigin } from "../../../services/http/relayReads";
import { useI18n } from "../../../shared/i18n";
import { ConfirmModal } from "../../../shared/ui/confirm-modal/ConfirmModal";
import { EdgeScrollArea } from "../../../shared/ui/edge-scrollbar";
import { AccessSwitchControl } from "./AccessSwitchControl";

import { WebVisitorsPanel } from "./WebVisitorsPanel";

type WebAccess = {
  enabled: boolean;
  phase: "disabled" | "connecting" | "online" | "reconnecting" | "restore_failed" | "access_denied" | "connection_failed";
  registered: boolean;
  url: string | null;
  max_browsers: number;
};

export function TianceWebPanel() {
  const { t } = useI18n();
  const [state, setState] = useState<WebAccess | null>(null);
  const [error, setError] = useState<"" | "desktopOnly" | "unavailable">("");
  const [actionError, setActionError] = useState<"" | "saveFailed" | "copyFailed">("");
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [limitDraft, setLimitDraft] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const revision = useRef(0);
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
    } catch { setActionError("saveFailed"); }
    finally { setSaving(false); }
  }
  async function copy() {
    if (!state?.url) return;
    try { await navigator.clipboard.writeText(state.url); setCopied(true); setActionError(""); }
    catch { setActionError("copyFailed"); }
  }
  async function saveLimit() {
    if (saving || limitDraft === null) return;
    ++revision.current;
    setSaving(true);
    setActionError("");
    try {
      setState(await fetchJson<WebAccess>("/gateway/web/browser-limit", {
        method: "PUT", body: JSON.stringify({ max_browsers: Number(limitDraft) }),
      }));
      setLimitDraft(null);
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
      <div className="access-management__external">
        <section className="access-management__section">
          <div className="access-management__control-row access-management__control-row--primary">
            <div className="access-management__control-copy">
              <h3>{t("accessManagement.web.enable")}</h3>
              <p>{t("accessManagement.web.description")}</p>
            </div>
            <AccessSwitchControl label={t("accessManagement.web.enable")} checked={!!state?.enabled}
              disabled={saving || !state} onChange={() => void configure(!state?.enabled)} />
          </div>
          {error && <p className="access-management__error" role="alert">{t(`accessManagement.web.${error}`)}</p>}
          <form className="access-management__control-row" onSubmit={e => { e.preventDefault(); void saveLimit(); }}>
            <label htmlFor="tianceweb-browser-limit" className="access-management__control-copy">
              <strong>{t("accessManagement.web.browserLimit")}</strong>
              <p>{t("accessManagement.web.browserLimitHint")}</p>
            </label>
            <input id="tianceweb-browser-limit" type="number" min={0} max={2147483647} step={1} required
              style={{width:"5em"}} value={limitDraft ?? state?.max_browsers ?? 1} disabled={saving || !state}
              onChange={e => setLimitDraft(e.target.value)} />
            <button className="access-management__copy" type="submit" disabled={saving || limitDraft === null}>{t("common.actions.save")}</button>
          </form>
          {actionError && <p className="access-management__error" role="alert">{t(`accessManagement.web.${actionError}`)}</p>}
        </section>
        {state?.enabled && <section className="access-management__section">
          <div className="access-management__section-heading">
            <h3>{t("accessManagement.web.link")}</h3>
            <span role="status" className={state.phase === "online" ? "access-management__status access-management__status--active" : "access-management__status"}>
              {state.phase !== "disabled" && t(`accessManagement.web.${state.phase}`)}
            </span>
          </div>
          <div className="access-management__share">
            {state.url && <QRCodeSVG value={state.url} size={171} marginSize={4} level="M"
              className="access-management__share-code" role="img" title={t("accessManagement.web.linkQr")} />}
            <div className="access-management__share-details">
              {state.url && <div className="access-management__control-row">
                <input readOnly aria-label={t("accessManagement.web.link")} value={state.url} onFocus={e => e.target.select()} className="access-management__web-link" />
                <button type="button" className="access-management__copy" onClick={() => void copy()}><Copy size={15} />
                  {t(copied ? "accessManagement.web.copied" : "accessManagement.external.copy")}</button>
              </div>}
              <div className="access-management__control-row">
                <p>{t("accessManagement.web.shareInfo")}</p>
                {state.phase === "access_denied" || state.phase === "connection_failed" ?
                  <button type="button" className="access-management__copy" disabled={saving} onClick={() => void configure(true)}>{t("common.actions.retry")}</button> :
                  <button type="button" className="access-management__copy" disabled={saving} onClick={() => setConfirmRotate(true)}>{t("accessManagement.web.rotate")}</button>}
              </div>
            </div>
          </div>
        </section>}
      </div>
    </EdgeScrollArea>
    {state && <WebVisitorsPanel />}
    {confirmRotate && <ConfirmModal danger title={t("accessManagement.web.rotate")} message={t("accessManagement.web.rotateConfirm")}
      confirmLabel={t("accessManagement.web.rotate")} cancelLabel={t("common.actions.cancel")} onCancel={() => setConfirmRotate(false)}
      onConfirm={() => { setConfirmRotate(false); void configure(true, true); }} />}
  </div>;
}
