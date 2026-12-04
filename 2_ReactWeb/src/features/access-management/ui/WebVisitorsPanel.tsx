import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { fetchJson, fetchNoContent, HttpRequestError } from "../../../services/http/httpClient";
import { useI18n } from "../../../shared/i18n";
import { ConfirmModal } from "../../../shared/ui/confirm-modal/ConfirmModal";
import { EdgeScrollArea } from "../../../shared/ui/edge-scrollbar";
import { SettingsViewTabs } from "../../../shared/ui/settings-view-tabs/SettingsViewTabs";
import "./web-visitors.css";

type Page<T> = { items: T[]; size: number; more: boolean };
type Location = Partial<Record<"zh-CN" | "en" | "ru", string>>;
type Group = { location?: Location; ip: string; client: string; count: number; online: number; seen: number; blocked: boolean };
type Visit = { id: number; client: string; started: number; seen: number; ended: number | null;
  reason: "offline" | "disconnected" | "blocked" | "replaced" | null };
type Ban = { location?: Location; ip: string; added: number; client: string };
type View = "groups" | "blocked";
const endpoint = "/gateway/web/visitors/";

function usePage<T>(path: string | null, refresh: number) {
  const [result, setResult] = useState<{ path: string; page?: Page<T>; failed?: boolean }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const page = await fetchJson<Page<T>>(endpoint + path, { cache: "no-store", signal: controller.signal });
        if (!controller.signal.aborted) setResult({ path: path!, page });
      } catch {
        if (!controller.signal.aborted) setResult({ path: path!, failed: true });
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(read, 8000);
      }
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, refresh]);
  return result?.path === path ? result : undefined;
}

function Pager({ offset, page, onChange }: {
  offset: number; page?: Page<unknown>; onChange: (offset: number) => void;
}) {
  const { t } = useI18n();
  if (!page || (!offset && !page.more)) return null;
  return <div className="web-visitors__pager">
    <button type="button" disabled={!offset} onClick={() => onChange(Math.max(0, offset - page.size))}>{t("accessManagement.visitors.previous")}</button>
    <span>{Math.floor(offset / page.size) + 1}</span>
    <button type="button" disabled={!page.more} onClick={() => onChange(offset + page.size)}>{t("accessManagement.visitors.next")}</button>
  </div>;
}

export function WebVisitorsPanel() {
  const { t, language } = useI18n();
  const [view, setView] = useState<View>("groups");
  const [offset, setOffset] = useState(0);
  const [ip, setIp] = useState<string | null>(null);
  const [visitOffset, setVisitOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [pendingBan, setPendingBan] = useState<string | null>(null);
  const [addressDraft, setAddressDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<"conflict" | "invalidIp" | "actionFailed" | null>(null);
  const groups = usePage<Group>(view === "groups" ? "groups?offset=" + offset : null, refresh);
  const bans = usePage<Ban>(view === "blocked" ? "blocked?offset=" + offset : null, refresh);
  const details = usePage<Visit>(view === "groups" && ip
    ? "visits?ip=" + encodeURIComponent(ip) + "&offset=" + visitOffset : null, refresh);
  const list = view === "groups" ? groups : bans;
  const time = (stamp: number) => new Date(stamp * 1000).toLocaleString(language, { dateStyle: "short", timeStyle: "medium" });
  const client = (name: string) => name || t("accessManagement.visitors.unknown");

  function renderLocation(location?: Location) {
    const locale = language.startsWith("zh") ? "zh-CN" : language.startsWith("ru") ? "ru" : "en";
    const name = location?.[locale] || location?.en;
    if (!name) return <span className="web-visitors__location">{t("accessManagement.visitors.unknownLocation")}</span>;
    const source = t("accessManagement.visitors.locationSource");
    return <a className="web-visitors__location" href="https://db-ip.com/" target="_blank" rel="noreferrer"
      title={source} aria-label={`${name} · ${source}`}>{name}</a>;
  }

  async function act(action: "ban" | "unban" | "disconnect", address: string, visit?: Visit) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const query = visit ? "id=" + visit.id : "ip=" + encodeURIComponent(address);
      const group = action === "ban" ? groups?.page?.items.find(item => item.ip === address) : undefined;
      await fetchNoContent(endpoint + action + "?" + query, {
        method: "POST", body: group ? JSON.stringify({client:group.client, location:group.location}) : undefined,
      });
      if (action === "ban") { setPendingBan(null); setAddressDraft(""); }
    } catch (e) {
      setError(e instanceof HttpRequestError && e.status === 409 ? "conflict"
        : e instanceof HttpRequestError && e.status === 400 && action === "ban" ? "invalidIp" : "actionFailed");
    } finally {
      sending.current = false;
      setBusy(false);
      setRefresh(n => n + 1);
    }
  }

  function changePage(next: number) { setOffset(next); setIp(null); setVisitOffset(0); }
  const tabs = [
    { id: "groups" as const, label: t("accessManagement.visitors.groups") },
    { id: "blocked" as const, label: t("accessManagement.visitors.blacklist") },
  ];
  return <section className="access-management__section web-visitors">
    <SettingsViewTabs compact activeView={view} tabs={tabs} ariaLabel={t("accessManagement.visitors.label")}
      onChange={next => { setView(next); changePage(0); setError(null); }} />
    <EdgeScrollArea key={view + offset} role="tabpanel" tabIndex={0}
      aria-label={t(view === "groups" ? "accessManagement.visitors.groups" : "accessManagement.visitors.blacklist")}>
      <div className="web-visitors__content">
        {view === "blocked" && <form className="access-management__control-row" onSubmit={event => {
          event.preventDefault();
          if (addressDraft.trim()) { setError(null); setPendingBan(addressDraft.trim()); }
        }}>
          <input className="access-management__web-link" value={addressDraft} aria-label="IP" placeholder="IPv4 / IPv6"
            maxLength={64} onChange={event => setAddressDraft(event.target.value)} />
          <button className="access-management__copy" type="submit" disabled={busy || !addressDraft.trim()}>{t("accessManagement.visitors.ban")}</button>
        </form>}
        {error && !pendingBan && <p role="alert">{t(`accessManagement.visitors.${error}`)}</p>}
        {list?.failed ? <p role="alert">{t("accessManagement.visitors.loadFailed")}</p> :
          !list?.page ? <p role="status">{t("common.status.loading")}</p> :
          !list.page.items.length && <p>{t(view === "groups" ? "accessManagement.visitors.noVisits" : "accessManagement.visitors.noBans")}</p>}
        {groups?.page?.items.map(group => <div className="web-visitors__group" key={group.ip}>
          <div className="web-visitors__row">
            <div className="web-visitors__info web-visitors__summary">
              <button type="button" className="web-visitors__expand" aria-label={group.ip} aria-expanded={ip === group.ip} onClick={() => {
                setIp(ip === group.ip ? null : group.ip); setVisitOffset(0);
              }}>
                {ip === group.ip ? <CaretDown /> : <CaretRight />}
              </button>
              <div><strong>{group.ip}{renderLocation(group.location)}</strong><small>{client(group.client)} · {t("accessManagement.visitors.last", { time: time(group.seen) })}</small></div>
            </div>
            <span className={group.online ? "web-visitors__online" : undefined}>
              {t("accessManagement.visitors.count", { online: group.online, count: group.count })}</span>
            {group.blocked ? <span>{t("accessManagement.visitors.banned")}</span> :
              <button className="access-management__copy" type="button" disabled={busy} onClick={() => { setError(null); setPendingBan(group.ip); }}>{t("accessManagement.visitors.ban")}</button>}
          </div>
          {group.ip === ip && <div className="web-visitors__details">
            {details?.failed ? <p role="alert">{t("accessManagement.visitors.loadFailed")}</p> :
              !details?.page && <p>{t("common.status.loading")}</p>}
            {details?.page?.items.map(visit => <div className="web-visitors__row" key={visit.id}>
              <div className="web-visitors__info"><strong>{client(visit.client)}</strong>
                <small>{time(visit.started)} – {visit.ended === null ? t("accessManagement.visitors.now") : time(visit.ended)}</small>
                <small>{t("accessManagement.visitors.last", { time: time(visit.seen) })}</small></div>
              <span className={visit.ended === null ? "web-visitors__online" : undefined}>
                {t(`accessManagement.visitors.${visit.reason ?? "online"}`)}</span>
              {visit.ended === null && <button className="access-management__copy" type="button" disabled={busy}
                onClick={() => void act("disconnect", group.ip, visit)}>{t("accessManagement.visitors.disconnect")}</button>}
            </div>)}
            <Pager offset={visitOffset} page={details?.page} onChange={setVisitOffset} />
          </div>}
        </div>)}
        {bans?.page?.items.map(ban => <div className="web-visitors__row web-visitors__group" key={ban.ip}>
          <div className="web-visitors__info"><strong>{ban.ip}{ban.location && renderLocation(ban.location)}</strong><small>{ban.client && ban.client + " · "}{t("accessManagement.visitors.added", { time: time(ban.added) })}</small></div>
          <button className="access-management__copy" type="button" disabled={busy} onClick={() => void act("unban", ban.ip)}>{t("accessManagement.visitors.unban")}</button>
        </div>)}
        <Pager offset={offset} page={list?.page} onChange={changePage} />
      </div>
    </EdgeScrollArea>
    {pendingBan && <ConfirmModal dialogClassName="confirm-modal--square" danger
      title={t("accessManagement.visitors.ban")} message={t("accessManagement.visitors.confirmBan", { ip: pendingBan })}
      confirmLabel={t("accessManagement.visitors.ban")} cancelLabel={t("common.actions.cancel")}
      confirmDisabled={busy} cancelDisabled={busy} onConfirm={() => void act("ban", pendingBan)}
      onCancel={() => { setPendingBan(null); setError(null); }}>
      {error && <p role="alert">{t(`accessManagement.visitors.${error}`)}</p>}
    </ConfirmModal>}
  </section>;
}
