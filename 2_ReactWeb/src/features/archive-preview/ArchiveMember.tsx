import { lazy, Suspense, useEffect, useState } from "react";
import { downloadBrowserFile } from "../../services/editor/fileAssetUrls";
import { archiveUrl, type ArchiveEntry } from "./archiveApi";

const PdfPreview = lazy(() => import("../pdf-preview/ui/PdfPreview").then(m => ({ default: m.PdfPreview })));
const ImagePreview = lazy(() => import("../document-editor-canvas/ui/ImagePreview").then(m => ({ default: m.ImagePreview })));

function decodeText(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 255 && bytes[1] === 254) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 254 && bytes[1] === 255) return new TextDecoder("utf-16be").decode(bytes);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return new TextDecoder("gb18030").decode(bytes); }
}

export function ArchiveMember({ entry, src, version }: { entry: ArchiveEntry; src: string; version: string }) {
  const url = archiveUrl(src, "/member", { name: entry.path, version });
  const name = entry.path.split("/").pop()!;
  const kind = /\.(png|jpe?g|webp|bmp|gif)$/i.test(name) ? "image" : /\.pdf$/i.test(name) ? "pdf"
    : /\.(txt|md|csv|tsv|jsonl?|ya?ml|toml|ini|log|xml|html?|css|[cm]?[jt]sx?|py|sh|ps1|bat|c|cpp|h|java|sql|rs|go|conf|svg)$/i.test(name)
      || /^(readme|license|makefile)$/i.test(name) ? "text" : "other";
  const blocked = entry.encrypted ? "此文件已加密。" : entry.link ? "此条目是链接。"
    : kind === "other" ? "此格式可下载后打开。" : entry.size > (kind === "text" ? 2 : 48) * 1024 * 1024 ? "文件较大，可下载后打开。" : "";
  const [content, setContent] = useState<{ value?: string; error?: string }>({});
  useEffect(() => {
    if (blocked) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    async function load() {
      const response = await fetch(url, { signal: controller.signal, credentials: "include" });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error?.message || body?.detail || "无法读取包内文件。");
      }
      const value = kind === "text" ? decodeText(await response.arrayBuffer()) : await response.blob();
      if (controller.signal.aborted) return;
      if (typeof value === "string") setContent({ value });
      else { objectUrl = URL.createObjectURL(value); setContent({ value: objectUrl }); }
    }
    void load().catch(e => { if (!controller.signal.aborted) setContent({ error: String(e.message || e) }); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [url, blocked, kind]);
  if (blocked || content.error) return <div className="arch__empty">
    <span>{blocked || content.error}</span>{!entry.encrypted && !entry.link &&
      <button className="arch__action" onClick={() => downloadBrowserFile(url, name)}>下载文件</button>}
  </div>;
  if (content.value === undefined) return <div className="arch__empty" role="status">读取中…</div>;
  if (kind === "text") return <pre className="arch__text">{content.value}</pre>;
  return <Suspense fallback={null}>{kind === "pdf"
    ? <PdfPreview fileName={name} displayPath={entry.path} src={content.value} />
    : <ImagePreview fileName={name} displayPath={entry.path} src={content.value} />}</Suspense>;
}
