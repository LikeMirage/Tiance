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
    bans = values.get("webIpBans", {})
    try:
        if not isinstance(bans, dict) or len(bans) > 8192 or any(
            visitor_ip(ip) != ip or not isinstance(row, dict) or type(row.get("added")) is not int
            for ip, row in bans.items()
        ):
            raise ValueError
    except ValueError as exc:
        raise InvalidSecuritySettings("本机 TianceWeb 黑名单格式无效。") from exc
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
