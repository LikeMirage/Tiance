"""Formats accepted by image attachments and their on-disk filenames."""
from mimetypes import guess_type
from pathlib import Path

from app.core.errors import BadRequestError


IMAGE_EXTENSIONS = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/bmp": ".bmp",
}
_MIME_BY_SUFFIX = {suffix: mime for mime, suffix in IMAGE_EXTENSIONS.items()}
_MIME_BY_SUFFIX[".jpeg"] = "image/jpeg"


def _detect_image_type(header: bytes) -> str | None:
    if header.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if header.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if header.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        return "image/webp"
    if header.startswith(b"BM"):
        return "image/bmp"
    return None


def image_content_type(header: bytes) -> str:
    mime_type = _detect_image_type(header)
    if mime_type is None:
        raise BadRequestError("无法识别图片内容，仅支持 PNG、JPEG、WebP、GIF 或 BMP 图片。")
    return mime_type


def validate_image_signature(content: bytes, mime_type: str) -> None:
    if _detect_image_type(content) != mime_type:
        raise BadRequestError("图片内容和图片类型不匹配。")


def image_type_for_name(name: str) -> str | None:
    suffix = Path(name).suffix.lower()
    # Windows file associations can override the standard type, e.g. for .webp.
    return _MIME_BY_SUFFIX.get(suffix) or guess_type("image" + suffix)[0]


def image_path_for_type(path: Path, mime_type: str) -> Path:
    if image_type_for_name(path.name) == mime_type:
        return path
    return path.with_suffix(IMAGE_EXTENSIONS[mime_type])
