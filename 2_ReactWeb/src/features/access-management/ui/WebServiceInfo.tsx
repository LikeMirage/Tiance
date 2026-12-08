import { useEffect, useState } from "react";
import { fetchJson } from "../../../services/http/httpClient";
import { useI18n } from "../../../shared/i18n";

const serviceSections = ["service", "data", "protection", "limits"] as const;
export function ServiceNotice() {
  const { t } = useI18n();
  return <article className="web-service-notice">{serviceSections.map(key =>
    <section key={key}><h4>{t(`accessManagement.web.notice.${key}Title`)}</h4>
      <p>{t(`accessManagement.web.notice.${key}`)}</p></section>
  )}</article>;
}

type Registration = { name: string; registered_ip: string; registered_at: number; last_ip: string | null; last_seen: number | null };
export function RegistrationDetails({ clientName, phase }: { clientName: string | null; phase: string }) {
  const { t, language } = useI18n();
  const [record, setRecord] = useState<Registration | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    fetchJson<Registration>("/gateway/web/visitors/registration", { signal: controller.signal, cache: "no-store" })
      .then(value => { if (!controller.signal.aborted) setRecord(value); })
      .catch(() => { if (!controller.signal.aborted) { setRecord(null); setFailed(true); } });
    return () => controller.abort();
  }, [clientName, phase, attempt]);
  return <section className="web-registration"><h4>{t("accessManagement.web.registration")}</h4>
    {record ? <dl>{(["name", "registered_ip", "registered_at", "last_ip", "last_seen"] as const).map(key => {
      const value = record[key];
      return <div key={key}><dt>{t(`accessManagement.web.registeredFields.${key}`)}</dt>
        <dd>{typeof value === "number" ? new Date(value * 1000).toLocaleString(language) : value ?? "—"}</dd></div>;
    })}</dl> : failed ? <p role="status">{t("accessManagement.web.registrationUnavailable")} <button type="button" className="web-action" onClick={() => retry(n => n + 1)}>{t("common.actions.retry")}</button></p> : <p>{t("accessManagement.loading")}</p>}
  </section>;
}
