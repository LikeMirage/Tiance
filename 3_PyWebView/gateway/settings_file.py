"""On-disk v2 security settings, shared by the desktop launcher and gateway."""
import json
import ipaddress
import re
from pathlib import Path


class InvalidSecuritySettings(ValueError):
    pass


class UnsupportedSecurityVersion(ValueError):
    pass


def settings_path(data_root):
    return Path(data_root) / "security" / "access-security-v2.json"


def visitor_ip(value):
    if not isinstance(value, str) or "%" in value:
        raise ValueError("无效的访客 IP 地址。")
    ip = ipaddress.ip_address(value)
    return str(getattr(ip, "ipv4_mapped", None) or ip)


IP_LIST_KEYS = {"black": "webIpBans", "white": "webIpAllows"}


def ip_list_enabled(values):
    # Older desktops had an always-active blacklist, including bans imported on first connect.
    enabled = values.get("webListEnabled")
    return bool(values["webIpBans"]) if enabled is None else enabled


def denies_visitor(values, ip):
    if not ip_list_enabled(values):
        return False
    mode = values["webListMode"]
    listed = ip in values[IP_LIST_KEYS[mode]]
    return ip == "unknown" or (not listed if mode == "white" else listed)


def read_settings(path):
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return {}
    return parse_settings(raw)


def parse_settings(raw):
    try:
        doc = json.loads(raw.decode("utf-8-sig"))
    except (ValueError, RecursionError) as exc:
        raise InvalidSecuritySettings("访问安全配置无法解析。") from exc
    if not isinstance(doc, dict) or type(doc.get("version")) is not int:
        raise InvalidSecuritySettings("访问安全配置缺少有效的版本号。")
    if doc["version"] != 2:
        raise UnsupportedSecurityVersion("访问安全配置版本不匹配，请使用对应版本的天策。")
    values = doc.get("settings")
    if not isinstance(values, dict) or not {"passwordHash", "passwordSalt"} <= values.keys():
        raise InvalidSecuritySettings("访问安全配置缺少密码字段。")
    limit = values.get("maxWebBrowsers", 1)
    if type(limit) is not int or not 0 <= limit <= 2**31 - 1:
        raise InvalidSecuritySettings("远程网页的在线浏览器上限无效。")
    try:
        for key in IP_LIST_KEYS.values():
            entries = values.get(key, {})
            if not isinstance(entries, dict) or len(entries) > 8192 or any(
                visitor_ip(ip) != ip or not isinstance(row, dict) or type(row.get("added")) is not int
                for ip, row in entries.items()
            ):
                raise ValueError
        if (values.get("webListMode", "black") not in ("black", "white")
                or type(values.get("webListEnabled")) not in (bool, type(None))):
            raise ValueError
    except ValueError as exc:
        raise InvalidSecuritySettings("本机 TianceWeb IP 名单格式无效。") from exc
    name = values.get("webClientName", "")
    if not isinstance(name, str) or len(name) > 128 or (name and not name.isprintable()):
        raise InvalidSecuritySettings("TianceWeb 客户端名称无效。")
    hashed, salt = values["passwordHash"], values["passwordSalt"]
    if (hashed, salt) != (None, None) and not (
        isinstance(hashed, str) and re.fullmatch("[0-9a-fA-F]{64}", hashed)
        and isinstance(salt, str) and re.fullmatch("[0-9a-fA-F]{32}", salt)
    ):
        raise InvalidSecuritySettings("访问密码记录不完整或格式损坏。")
    port = values.get("httpsPort", 18443)
    if (type(port) is not int or not 1 <= port <= 65535
            or any(type(values.get(key, False)) is not bool for key in ("httpsEnabled", "localBypassEnabled"))
            or not isinstance(values.get("certificatePath", ""), str)):
        raise InvalidSecuritySettings("本机访问或 HTTPS 设置格式损坏。")
    if (type(values.get("revision", 0)) is not int or values.get("revision", 0) < 0
            or any(values.get(key) is not None and not isinstance(values[key], str)
                   for key in ("certificatePassword", "deviceId", "deviceKey", "invite"))):
        raise InvalidSecuritySettings("访问凭据或远程链接设置格式损坏。")
    return values
