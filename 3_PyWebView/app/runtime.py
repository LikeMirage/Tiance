from dataclasses import dataclass
from urllib.parse import urljoin

from app.config import ShellSettings
from app.startup_page import render_startup_page
from app.startup_timing import mark
from app.web_addresses import is_frontend_document


@dataclass(frozen=True)
class LaunchTarget:
    url: str | None = None
    html: str | None = None
    shell_api_allowed: bool = False


def resolve_launch_target(settings: ShellSettings) -> LaunchTarget:
    mark("launch target: resolving")
    mark("launch target: startup page selected")
    return LaunchTarget(
        html=render_startup_page(settings),
        shell_api_allowed=is_shell_api_allowed_url(settings.app_url, settings),
    )


def is_shell_api_allowed_url(url: str, settings: ShellSettings) -> bool:
    return is_frontend_document(url, settings, allow_remote=settings.allow_remote_shell_api, allow_file=True)


def is_startup_probe_url(url: str, settings: ShellSettings) -> bool:
    if url == f"{settings.api_url}/gateway/health":
        return True
    if url == settings.app_url:
        return is_shell_api_allowed_url(url, settings)
    return bool(settings.dev_url and url == urljoin(settings.dev_url, "/@vite/client")
                and is_shell_api_allowed_url(settings.dev_url, settings))
