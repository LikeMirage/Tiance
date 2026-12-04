import logging
from pathlib import Path
import re

from fastapi import FastAPI
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import Headers

from app.core.config import Settings
from app.core.http_encoding import accepts_gzip

logger = logging.getLogger(__name__)
_HASHED_ASSET = re.compile(r"^.+-[A-Za-z0-9_-]{8,}\.(?:js|css|woff2?|ttf|otf|png|jpe?g|webp|gif|svg|ico|wasm)(?:\.map)?$")

class FrontendStaticFiles(StaticFiles):
    def file_response(self, full_path, stat_result, scope, status_code=200):
        relative = Path(full_path).resolve().relative_to(Path(self.directory).resolve())
        versioned = relative.parts[0] == "assets" and _HASHED_ASSET.fullmatch(relative.name)
        compressible = versioned and relative.suffix in {".js", ".css"}
        headers = Headers(scope=scope)
        encoded = False
        if compressible and "range" not in headers and accepts_gzip(headers.get("accept-encoding", "")):
            compressed_path, compressed_stat = self.lookup_path(str(relative) + ".gz")
            if compressed_stat is not None:
                full_path, stat_result = compressed_path, compressed_stat
                encoded = True
        response = super().file_response(full_path, stat_result, scope, status_code=status_code)
        if compressible:
            response.headers.add_vary_header("Accept-Encoding")
        if encoded:
            response.headers["Content-Encoding"] = "gzip"
            response.headers["Content-Type"] = "text/javascript" if relative.suffix == ".js" else "text/css"
        if versioned:
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        else:
            # HTML and public/ files retain stable URLs across builds.
            response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
            response.headers["Pragma"] = "no-cache"
            response.headers["Expires"] = "0"
        return response


def mount_frontend_dist(application: FastAPI, settings: Settings) -> None:
    dist_path = settings.frontend_dist_path
    index_file = dist_path / "index.html"
    if not dist_path.is_dir() or not index_file.is_file():
        logger.info("Frontend dist not mounted because index.html is missing: %s", dist_path)
        return

    @application.get("/app", include_in_schema=False)
    async def frontend_app_redirect():
        return RedirectResponse(url="/app/")

    application.mount(
        "/app",
        FrontendStaticFiles(directory=str(dist_path), html=True),
        name="frontend",
    )
    logger.info("Frontend dist mounted at /app from %s", dist_path)
