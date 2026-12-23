"""Keep individual MinerU uploads within its PDF page limit."""
from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path


MAX_PDF_PAGES = 200


@dataclass(frozen=True)
class PdfPart:
    source: Path
    first: int
    last: int


def split_pdf(source: Path, directory: Path, known_pages: int) -> list[PdfPart]:
    if source.suffix.lower() != ".pdf" or known_pages <= MAX_PDF_PAGES:
        return []
    from pypdf import PdfReader, PdfWriter

    parts = []
    with source.open("rb") as stream:
        reader = PdfReader(stream)
        count = len(reader.pages)
        if count != known_pages:
            raise ValueError("读取期间 PDF 页数发生变化，请重试。")
        directory.mkdir()
        for start in range(0, count, MAX_PDF_PAGES):
            end = min(start + MAX_PDF_PAGES, count)
            path = directory / f"pages-{start + 1}-{end}.pdf"
            with PdfWriter() as writer:
                writer.append(reader, pages=(start, end), import_outline=False)
                writer.write(path)
            parts.append(PdfPart(path, start + 1, end))
    return parts


def rebase_structure(node, offset, image_reference):
    if isinstance(node, list):
        for child in node:
            rebase_structure(child, offset, image_reference)
    elif isinstance(node, dict):
        for key, value in node.items():
            if key in ("page_idx", "page_index", "page_no") and type(value) is int and value >= 0:
                node[key] = value + offset
            elif isinstance(value, str) and (key in ("path", "image_source") or key.endswith("_path")):
                node[key] = image_reference(value)
            else:
                rebase_structure(value, offset, image_reference)


def join_structure(parts, output: Path) -> None:
    """Keep MinerU's list or page-container format, including its version metadata."""
    merged = None
    container = None
    for source, offset, resolve_image in parts:
        value = json.loads(source.read_text(encoding="utf-8"))
        rebase_structure(value, offset, resolve_image)
        if isinstance(value, list):
            key, rows = None, value
        elif isinstance(value, dict):
            key = next((k for k in ("pdf_info", "pages") if isinstance(value.get(k), list)), None)
            if key is None:
                raise ValueError(f"无法合并 {source.name} 的结构格式")
            rows = value[key]
        else:
            raise ValueError(f"无法合并 {source.name} 的结构格式")
        if merged is None:
            merged, container = value, key
        elif key != container:
            raise ValueError(f"{source.name} 的各分段结构格式不一致")
        else:
            (merged if container is None else merged[container]).extend(rows)
    output.write_text(json.dumps(merged, ensure_ascii=False), encoding="utf-8")
