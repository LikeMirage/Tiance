import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowLineDown, ArrowsClockwise, CaretLeft, CaretRight, DownloadSimple, File, FileZip, Folder, LockSimple, MagnifyingGlass, ShieldCheck, X } from "@phosphor-icons/react";
import { downloadBrowserFile } from "../../services/editor/fileAssetUrls";
import { HttpRequestError } from "../../services/http/httpClient";
import { ArchiveMember } from "./ArchiveMember";
import { archiveUrl, extractArchive, readDirectory, repackArchive, sizeLabel, verifyArchive, type ArchiveEntry, type ArchivePage, type ArchiveSort } from "./archiveApi";
import "./archive-preview.css";

const pageSize = 100;

export function ArchivePreview({ src, fileName, allowExtract = true, onMissing }: {
  src: string; fileName: string; allowExtract?: boolean; onMissing?: () => void;
}) {
  const [folder, setFolder] = useState("");
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [sort, setSort] = useState<ArchiveSort>("name");
  const [descending, setDescending] = useState(false);
  const [reload, setReload] = useState(0);
  const [page, setPage] = useState<ArchivePage>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Map<string, ArchiveEntry>>(new Map());
  const [member, setMember] = useState<ArchiveEntry>();
  const [destination, setDestination] = useState<string | null>(null);
  const [outputAction, setOutputAction] = useState<"extract" | "repack">("extract");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastVersion = useRef("");
  const missingRef = useRef(onMissing);
  useEffect(() => { missingRef.current = onMissing; }, [onMissing]);
  const headerCheck = useRef<HTMLInputElement>(null);
  const allChecked = !!page?.items.length && page.items.every(item => selected.has(item.path));
  useEffect(() => {
    if (headerCheck.current) headerCheck.current.indeterminate = !allChecked && !!page?.items.some(item => selected.has(item.path));
  }, [page, selected, allChecked]);

  useEffect(() => {
    const timer = window.setTimeout(() => { setOffset(0); setQuery(search.trim()); }, 180);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    const controller = new AbortController();
    setError(""); setLoading(true);
    readDirectory(src, folder, query, offset, pageSize, sort, descending, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      if (lastVersion.current !== data.version) { setSelected(new Map()); setDestination(null); setMember(undefined); }
      lastVersion.current = data.version;
      if (offset && data.total <= offset) { setOffset(0); return; }
      setPage(data); setLoading(false);
      listRef.current?.scrollTo(0, 0);
    }).catch(e => {
      if (!controller.signal.aborted) {
        setPage(undefined); setError(String(e.message || e)); setLoading(false);
        if (e instanceof HttpRequestError && e.status === 404) missingRef.current?.();
      }
    });
    return () => controller.abort();
  }, [src, folder, query, offset, reload, sort, descending]);

  function go(path: string) {
    setFolder(path); setMember(undefined); setQuery(""); setSearch(""); setOffset(0);
    setSelected(new Map()); setDestination(null); setNotice("");
  }
  function toggle(items: ArchiveEntry[], checked: boolean) {
    setSelected(previous => {
      const next = new Map(previous);
      for (const item of items) { if (checked) next.set(item.path, item); else next.delete(item.path); }
      return next;
    });
  }
  const single = member ?? (selected.size === 1 ? selected.values().next().value : undefined);
  const canDownload = single && !single.directory && !single.encrypted && !single.link;
  const usable = !!page && !loading && !busy;
  const selectedCount = member ? 1 : selected.size;
  function download() {
    if (canDownload && page) downloadBrowserFile(archiveUrl(src, "/member", { name: single.path, version: page.version }), single.path.split("/").pop()!);
  }
  function chooseOutput(action: "extract" | "repack") {
    setOutputAction(action);
    const stem = fileName.replace(/\.[^.]+$/, "") || "文件";
    setDestination(action === "repack" ? stem + "-副本.zip" : stem);
    setNotice("");
  }
  async function run(action: "test" | "extract" | "repack") {
    if (!page || busy) return;
    setNotice(""); setBusy({ test: "正在校验…", extract: "正在解压…", repack: "正在打包…" }[action]);
    try {
      if (action === "test") { await verifyArchive(src, page.version); setNotice("校验通过"); }
      else {
        const members = member ? [member.path] : selected.size ? Array.from(selected.keys()) : null;
        if (action === "repack") {
          const result = await repackArchive(src, page.version, destination!.trim(), members);
          setNotice("已生成 " + result.destination);
        } else {
          const result = await extractArchive(src, page.version, destination!.trim(), members);
          setNotice("已解压 " + result.files + " 个文件至 " + result.destination);
        }
        setDestination(null);
      }
    } catch (e) { setNotice(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  }
  const segments = folder ? folder.split("/") : [];
  return <section className="arch" aria-label="压缩包浏览器" onKeyDown={e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && !member) { e.preventDefault(); searchRef.current?.focus(); }
    if (e.key === "Escape" && !busy) { if (destination !== null) setDestination(null); else if (member) setMember(undefined); }
  }}>
    <div className="arch__toolbar" role="toolbar" aria-label="压缩包操作">
      {allowExtract && <>
        <button className="arch__action arch__primary" disabled={!usable || !page?.entry_count} onClick={() => chooseOutput("extract")}><ArrowLineDown />{selectedCount ? "解压所选" : "全部解压"}</button>
        <button className="arch__action" disabled={!usable || !page?.entry_count} onClick={() => chooseOutput("repack")}><FileZip />另存为</button>
      </>}
      <button className="arch__action" disabled={!usable || !canDownload} onClick={download}><DownloadSimple />下载</button>
      <button className="arch__action" disabled={!usable} onClick={() => void run("test")}><ShieldCheck />校验</button>
      <button className="arch__action arch__icon" title="刷新目录" aria-label="刷新目录" disabled={!!busy || loading} onClick={() => { setMember(undefined); setNotice(""); setReload(n => n + 1); }}><ArrowsClockwise /></button>
      {!member && <label className="arch__search"><MagnifyingGlass /><input ref={searchRef} type="search" aria-label="搜索包内文件" placeholder="搜索包内文件" value={search} onChange={e => { setSearch(e.target.value); setDestination(null); setSelected(new Map()); }} /></label>}
    </div>
    {destination !== null && <form className="arch__extract" onSubmit={e => { e.preventDefault(); void run(outputAction); }}>
      <label>{outputAction === "extract" ? "解压到同级新文件夹" : "另存为 ZIP / 7z"}<input autoFocus value={destination} disabled={!!busy} onChange={e => setDestination(e.target.value)} /></label>
      <button className="arch__action arch__primary" disabled={!usable || !destination.trim()}>{outputAction === "extract" ? "解压" : "保存"}</button>
      <button className="arch__action arch__icon" type="button" aria-label="取消" disabled={!!busy} onClick={() => setDestination(null)}><X /></button>
    </form>}
    <nav className="arch__crumbs" aria-label="包内路径">
      {member && <button className="arch__action" onClick={() => setMember(undefined)}><ArrowLeft />返回</button>}
      <button className="arch__crumb" onClick={() => go("")}><FileZip />{fileName}</button>
      {segments.map((part, i) => <span key={i}><CaretRight /><button className="arch__crumb" onClick={() => go(segments.slice(0, i + 1).join("/"))}>{part}</button></span>)}
      {member && <span><CaretRight /><b>{member.path.slice(folder.length ? folder.length + 1 : 0)}</b></span>}
    </nav>
    {member && page ? <div className="arch__preview"><ArchiveMember key={member.path + page.version} src={src} version={page.version} entry={member} /></div> :
      <div className="arch__list" ref={listRef} aria-busy={loading}>
        <div className="arch__row arch__columns">
          <input type="checkbox" aria-label="选择本页全部条目" ref={headerCheck} checked={allChecked} disabled={!usable || !page?.items.length} onChange={e => toggle(page!.items, e.target.checked)} />
          {([["name", "名称"], ["size", "大小"], ["modified", "修改时间"]] as const).map(([field, label]) =>
            <button key={field} className={"arch__sort " + (field === "size" ? "arch__size" : field === "modified" ? "arch__date" : "")}
              aria-label={"按" + label + "排序"} onClick={() => {
                setDescending(field === sort ? !descending : field !== "name"); setSort(field); setOffset(0);
              }}>{label}{sort === field && <span aria-hidden="true">{descending ? " ↓" : " ↑"}</span>}</button>)}
        </div>
        {error ? <div className="arch__empty" role="alert">{error}</div> : loading ? <div className="arch__empty" role="status">读取目录中…</div> :
          !page?.items.length ? <div className="arch__empty">{query ? "未找到匹配条目" : "空目录"}</div> :
          page.items.map(item => <div className="arch__row" data-selected={selected.has(item.path)} key={item.path}>
            <input type="checkbox" aria-label={"选择 " + item.path} checked={selected.has(item.path)} onChange={e => toggle([item], e.target.checked)} />
            <button className="arch__entry" title={item.path} onClick={() => {
              if (item.directory) go(item.path); else { setDestination(null); setMember(item); }
            }}>{item.directory ? <Folder weight="fill" className="arch__folder" /> : item.encrypted ? <LockSimple /> : <File />}
              <span>{query ? item.path.slice(folder ? folder.length + 1 : 0) : item.path.split("/").pop()}</span>
            </button>
            <span className="arch__size">{item.directory ? "—" : sizeLabel(item.size)}</span>
            <time className="arch__date">{item.modified.slice(0, 16)}</time>
          </div>)}
      </div>}
    <footer className="arch__footer"><span role="status">{busy || notice || (selectedCount ? "已选 " + selectedCount + " 项" : page ? page.total + " 项" : "")}</span>
      {!member && !!page && page.total > pageSize && <div>
        <button className="arch__action arch__icon" aria-label="上一页" disabled={loading || !offset} onClick={() => setOffset(n => n - pageSize)}><CaretLeft /></button>
        {1 + Math.floor(offset / pageSize)} / {Math.ceil(page.total / pageSize)}
        <button className="arch__action arch__icon" aria-label="下一页" disabled={loading || offset + pageSize >= page.total} onClick={() => setOffset(n => n + pageSize)}><CaretRight /></button>
      </div>}
    </footer>
  </section>;
}
