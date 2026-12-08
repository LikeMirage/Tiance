import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { fetchJson, fetchNoContent, HttpRequestError } from "../../../services/http/httpClient";
import { useI18n } from "../../../shared/i18n";
import { ConfirmModal } from "../../../shared/ui/confirm-modal/ConfirmModal";
import { EdgeScrollArea } from "../../../shared/ui/edge-scrollbar";
import { ServiceNotice } from "./WebServiceInfo";
import { SettingsViewTabs } from "../../../shared/ui/settings-view-tabs/SettingsViewTabs";
import { AccessSwitchControl } from "./AccessSwitchControl";
import "./web-visitors.css";

type Page<T> = { items: T[]; size: number; more: boolean };
type Location = Partial<Record<"zh-CN" | "en" | "ru", string>>;
type Group = { location?: Location; ip: string; client: string; count: number; online: number; seen: number; blocked: boolean };
type Visit = { id: number; client: string; started: number; seen: number; ended: number | null;
  reason: "offline" | "disconnected" | "blocked" | "replaced" | null };
type Ban = { location?: Location; ip: string; added: number; client: string };
type View = "link" | "groups" | "list" | "terms";
type ListMode = "black" | "white";
const endpoint = "/gateway/web/visitors/";

function ListModeChoice({ value, disabled, onChange }: {
  value: ListMode; disabled: boolean; onChange: (mode: ListMode) => void;
}) {
  const { t } = useI18n();
  const name = useId();
  return <div className="web-list-choice" role="radiogroup" aria-label={t("accessManagement.visitors.ipLists")}>
    {(["black", "white"] as const).map(mode => <label key={mode}>
      <input type="radio" name={name} value={mode} checked={mode === value} disabled={disabled}
        onChange={() => onChange(mode)} />
      <span>{t(`accessManagement.visitors.${mode}`)}</span>
    </label>)}
  </div>;
}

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

export function WebVisitorsPanel({ link, mode, enabled, saving, onPolicyChange }: {
  link: ReactNode; mode: ListMode; enabled: boolean; saving: boolean;
  onPolicyChange: (change: { mode: ListMode } | { enabled: boolean }) => void;
}) {
  const { t, language } = useI18n();
  const [view, setView] = useState<View>("link");
  const [offset, setOffset] = useState(0);
  const [ip, setIp] = useState<string | null>(null);
  const [visitOffset, setVisitOffset] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [pendingBan, setPendingBan] = useState<string | null>(null);
  const [targetList, setTargetList] = useState<ListMode>("black");
  const [addressDraft, setAddressDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState<"conflict" | "invalidIp" | "actionFailed" | null>(null);
  const groups = usePage<Group>(view === "groups" ? "groups?offset=" + offset : null, refresh);
  const bans = usePage<Ban>(view === "list" ? (mode === "black" ? "blocked" : "allowed") + "?offset=" + offset : null, refresh);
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

  function chooseEntry(address: string) {
    setError(null); setTargetList(mode); setPendingBan(address);
  }

  async function act(action: "ban" | "unban" | "allow" | "unallow" | "disconnect", address: string, visit?: Visit) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      const query = visit ? "id=" + visit.id : "ip=" + encodeURIComponent(address);
      const adding = action === "ban" || action === "allow";
      const group = adding ? groups?.page?.items.find(item => item.ip === address) : undefined;
      await fetchNoContent(endpoint + action + "?" + query, {
        method: "POST", body: group ? JSON.stringify({client:group.client, location:group.location}) : undefined,
      });
      if (adding) { setPendingBan(null); setAddressDraft(""); }
    } catch (e) {
      setError(e instanceof HttpRequestError && e.status === 409 ? "conflict"
        : e instanceof HttpRequestError && e.status === 400 ? "invalidIp" : "actionFailed");
    } finally {
      sending.current = false;
      setBusy(false);
      setRefresh(n => n + 1);
    }
  }

  function changePage(next: number) { setOffset(next); setIp(null); setVisitOffset(0); }
  const tabs = [
    { id: "link" as const, label: t("accessManagement.web.accessLink") },
    { id: "groups" as const, label: t("accessManagement.visitors.groups") },
    { id: "list" as const, label: t("accessManagement.visitors.ipLists") },
    { id: "terms" as const, label: t("accessManagement.web.terms") },
  ];
  return <section className="access-management__section web-visitors">
    <SettingsViewTabs compact activeView={view} tabs={tabs} ariaLabel={t("accessManagement.visitors.label")}
      onChange={next => { setView(next); changePage(0); setError(null); }} />
    <EdgeScrollArea key={view + offset} role="tabpanel" tabIndex={0}
      aria-label={tabs.find(tab => tab.id === view)?.label}>
      {view === "link" ? link : view === "terms" ? <ServiceNotice /> :
      <div className="web-visitors__content">
        {view === "list" && <>
          <div className="web-visitors__policy">
            <div className="web-visitors__policy-head">
            <h3>{t("accessManagement.visitors.filter")}</h3>
            <AccessSwitchControl label={t("accessManagement.visitors.filter")} checked={enabled}
              disabled={saving || busy} onChange={() => onPolicyChange({enabled: !enabled})} />
            </div>
            <ListModeChoice value={mode} disabled={saving || busy} onChange={next => { changePage(0); onPolicyChange({mode: next}); }} />
            <p>{t(mode === "white" ? "accessManagement.visitors.whiteHint" : "accessManagement.visitors.blackHint")}</p>
          </div>
          <form className="web-settings__input-line web-visitors__add" onSubmit={event => {
          event.preventDefault();
          if (addressDraft.trim()) chooseEntry(addressDraft.trim());
        }}>
          <input className="access-management__web-link" value={addressDraft} aria-label="IP" placeholder="IPv4 / IPv6"
            maxLength={64} onChange={event => setAddressDraft(event.target.value)} />
          <button className="web-action web-action--accent" type="submit" disabled={saving || busy || !addressDraft.trim()}>{t("accessManagement.visitors.addEntry")}</button>
        </form></>}
        {error && !pendingBan && <p role="alert">{t(`accessManagement.visitors.${error}`)}</p>}
        {list?.failed ? <p role="alert">{t("accessManagement.visitors.loadFailed")}</p> :
          !list?.page ? <p role="status">{t("common.status.loading")}</p> :
          !list.page.items.length && <p>{t(view === "groups" ? "accessManagement.visitors.noVisits" : "accessManagement.visitors.emptyList")}</p>}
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
            <button className="web-action" type="button" disabled={busy || saving}
              onClick={() => chooseEntry(group.ip)}>{t("accessManagement.visitors.addEntry")}</button>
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
              {visit.ended === null && <button className="web-action" type="button" disabled={busy}
                onClick={() => void act("disconnect", group.ip, visit)}>{t("accessManagement.visitors.disconnect")}</button>}
            </div>)}
            <Pager offset={visitOffset} page={details?.page} onChange={setVisitOffset} />
          </div>}
        </div>)}
        {bans?.page?.items.map(ban => <div className="web-visitors__row web-visitors__group" key={ban.ip}>
          <div className="web-visitors__info"><strong>{ban.ip}{ban.location && renderLocation(ban.location)}</strong><small>{ban.client && ban.client + " · "}{t("accessManagement.visitors.added", { time: time(ban.added) })}</small></div>
          <button className="web-action" type="button" disabled={busy || saving}
            onClick={() => void act(mode === "black" ? "unban" : "unallow", ban.ip)}>{t("accessManagement.visitors.removeEntry")}</button>
        </div>)}
        <Pager offset={offset} page={list?.page} onChange={changePage} />
      </div>}
    </EdgeScrollArea>
    {pendingBan && <ConfirmModal dialogClassName="confirm-modal--square" danger={enabled && targetList === "black" && mode === "black"}
      title={t("accessManagement.visitors.addEntry")} message={pendingBan}
      confirmLabel={t("accessManagement.visitors.addEntry")} cancelLabel={t("common.actions.cancel")}
      confirmDisabled={busy} cancelDisabled={busy} onConfirm={() => void act(targetList === "black" ? "ban" : "allow", pendingBan)}
      onCancel={() => { setPendingBan(null); setError(null); }}>
      {view === "groups" && <ListModeChoice value={targetList} disabled={busy} onChange={setTargetList} />}
      {error && <p role="alert">{t(`accessManagement.visitors.${error}`)}</p>}
    </ConfirmModal>}
  </section>;
}
