"""Account registration, path-only login, and separate IMAP/POP and SMTP tests."""

import copy
import hmac
import os
import re
from pathlib import Path

import mail_store as st
from mail_auth import authorize, refresh
from mail_store import MailError, require
from transport import connect

HOSTS = {
    "qq": ("imap.qq.com", "pop.qq.com", "smtp.qq.com"),
    "exmail": ("imap.exmail.qq.com", "pop.exmail.qq.com", "smtp.exmail.qq.com"),
    "163": ("imap.163.com", "pop.163.com", "smtp.163.com"),
    "126": ("imap.126.com", "pop.126.com", "smtp.126.com"),
    "yeah": ("imap.yeah.net", "pop.yeah.net", "smtp.yeah.net"),
    "aliyun": ("imap.qiye.aliyun.com", "pop.qiye.aliyun.com", "smtp.qiye.aliyun.com"),
    "gmail": ("imap.gmail.com", "pop.gmail.com", "smtp.gmail.com"),
    "outlook": ("outlook.office365.com", "outlook.office365.com", "smtp-mail.outlook.com"),
    "microsoft365": ("outlook.office365.com", "outlook.office365.com", "smtp.office365.com"),
    "icloud": ("imap.mail.me.com", None, "smtp.mail.me.com"),
    "yahoo": ("imap.mail.yahoo.com", "pop.mail.yahoo.com", "smtp.mail.yahoo.com"),
}
DOMAINS = {
    **{d + ".com": d for d in ("qq", "163", "126", "gmail", "outlook", "icloud", "yahoo")},
    "foxmail.com": "qq",
    "yeah.net": "yeah",
    "googlemail.com": "gmail",
    "hotmail.com": "outlook",
    "live.com": "outlook",
    "msn.com": "outlook",
    "me.com": "icloud",
    "mac.com": "icloud",
}
OAUTH = ("gmail", "outlook", "microsoft365")
LABELS = {
    "email": "邮箱地址",
    "username": "登录用户名",
    "auth_code": "授权码",
    "password": "密码",
    "client_id": "客户端ID",
    "client_secret": "客户端密钥",
}


def public(a):
    return {
        "account_id": a["id"],
        **{
            k: a[k]
            for k in (
                "name",
                "email",
                "provider",
                "protocol",
                "auth",
                "incoming",
                "smtp",
                "enabled",
                "signature",
                "display_name",
            )
            if k in a
        },
        "logged_in": bool(a.get("credential")),
        "pending_login": bool(a.get("pending")),
    }


def prepare(a, p):
    prior = list(a.get("pending", {}).values())
    if prior and all(Path(path).is_file() for path in prior):
        return {**public(a), **a["pending"], "note": "已有待填写文件，请直接更正并使用原路径。"}
    split = p.get("file_layout") == "split"
    oauth = a["auth"] == "oauth2"
    fields = ["email"]
    if oauth:
        fields += ["client_id"]
        if a["provider"] == "gmail":
            fields += ["client_secret"]
    else:
        fields += ["password" if a["auth"] == "password" else "auth_code"]
        if a["provider"] == "custom":
            fields += ["username"]
    folder = st.private_dir() / st.token()
    folder.mkdir(mode=0o700)
    note = "仅在此处填写，保存并关闭后告知 AI。请勿将凭证发到对话中。"
    if oauth:
        note += " 客户端信息来自已注册的桌面应用，稍后还需在浏览器中授权。"
    elif a["auth"] == "app_password":
        note += " 请填写邮箱服务商生成的客户端授权码或应用专用密码。"
    if a.get("incoming"):
        note += " 请核对收发服务器：" + a["incoming"]["host"] + " / " + a["smtp"]["host"]
    paths = {}
    if split:
        for k in fields:
            f = folder / (LABELS[k] + ".txt")
            f.write_text("", encoding="utf-8-sig")
            paths[k + "_file"] = str(f)
    else:
        f = folder / "邮箱登录.txt"
        lines = [LABELS[k] + "：" + (a.get("email", "") if k == "email" else "") for k in fields]
        f.write_text("# " + note + "\n" + "\n".join(lines) + "\n", encoding="utf-8-sig")
        paths["credentials_file"] = str(f)
    a["pending"] = paths
    st.save(a)
    opened = []
    if p.get("open_file", True):
        for path in paths.values():
            try:
                os.startfile(path)
                opened.append(path)
            except (AttributeError, OSError):
                pass
    return {
        **public(a),
        **paths,
        "opened": opened,
        "note": note,
        "previous_files_to_review": [path for path in prior if Path(path).exists()],
    }


def new(p):
    provider = p.get("provider", "auto")
    proto = p.get("protocol", "imap")
    auth = p.get("auth", "oauth2" if provider in ("outlook", "microsoft365") else "app_password")
    require(
        auth != "oauth2" or provider in OAUTH,
        "AUTH_TYPE",
        "OAuth 需明确选择 gmail、outlook 或 microsoft365。",
    )
    require(
        provider not in ("outlook", "microsoft365") or auth == "oauth2",
        "AUTH_TYPE",
        "微软预设要求 OAuth 2.0。",
    )
    require(not (provider == "icloud" and proto == "pop3"), "PROTOCOL", "iCloud 请用 IMAP。")
    a = {
        "id": "mail_" + st.token(),
        "name": p["name"],
        "provider": provider,
        "protocol": proto,
        "auth": auth,
        "enabled": True,
        "signature": "",
        "display_name": "",
    }
    if provider == "custom":
        a["incoming"], a["smtp"] = p[proto], p["smtp"]
        for s in [a["incoming"], a["smtp"]]:
            require(
                re.fullmatch(r"[a-zA-Z0-9.-]+", s["host"]), "HOST", "请填写主机名，不要填写 URL 或凭证。"
            )
    return prepare(a, p)


def read_form(a, p):
    require(
        a.get("pending") and a["pending"] == p, "FILE_MISMATCH", "请使用该账户本次生成的整套模板路径。"
    )
    data, stamps = {}, {}
    for key, name in p.items():
        path = Path(name)
        require(
            path.parent.parent == st.private_dir()
            and path.resolve() == path
            and path.exists()
            and st.plain_file(path)
            and path.stat().st_size < 32768,
            "INVALID_FILE",
            "模板丢失、链接异常或文件过大，请核对路径。",
        )
        raw = path.read_bytes()
        stamps[path] = st.digest(raw)
        try:
            value = raw.decode("utf-8-sig").rstrip("\r\n")
        except UnicodeError:
            raise MailError("FILE_ENCODING", "请将模板保存为 UTF-8。")
        if key == "credentials_file":
            names = {v: k for k, v in LABELS.items()}
            for line in value.splitlines():
                if not line.strip() or line.startswith("#"):
                    continue
                parts = re.split("[:：]", line, maxsplit=1)
                field = names.get(parts[0].strip())
                require(
                    len(parts) == 2 and field and field not in data,
                    "FILE_FIELDS",
                    "请保留模板中的字段名称，每个字段一行。",
                )
                data[field] = parts[1]
        else:
            data[key[:-5]] = value
    for k, v in data.items():
        require(not re.search(r"[\r\n\x00]", v), "FILE_FIELDS", "请每个字段只填一行。")
        if k != "password":
            data[k] = v.strip()
    return data, stamps


def configure(a, data):
    address = data.get("email", "")
    require(re.fullmatch(r'[^@\s<>;,"\x00-\x1f]+@[\w.-]+\.[\w-]+', address), "EMAIL", "请检查邮箱地址。")
    require(
        not a.get("email") or address.casefold() == a["email"].casefold(),
        "WRONG_ACCOUNT",
        "重新登录时不能替换账户身份，请核对原地址。",
    )
    a["email"] = address
    provider = a["provider"]
    if provider == "auto":
        provider = DOMAINS.get(address.split("@")[-1].lower())
        require(provider, "UNKNOWN_PROVIDER", "域名没有预设，请选择服务商或指定自定义服务器。")
        require(
            provider not in ("outlook", "microsoft365"),
            "AUTH_TYPE",
            "微软邮箱请使用 outlook 或 microsoft365 预设重新添加，走 OAuth。",
        )
        a["provider"] = provider
    if provider != "custom":
        imap, pop, smtp = HOSTS[provider]
        is_pop = a["protocol"] == "pop3"
        require(not is_pop or pop, "PROTOCOL", "此预设不支持 POP3。")
        a["incoming"] = {
            "host": pop if is_pop else imap,
            "port": 995 if is_pop else 993,
            "security": "tls",
        }
        start = provider in ("outlook", "microsoft365", "icloud", "gmail")
        a["smtp"] = {
            "host": smtp,
            "port": 587 if start else 465,
            "security": "starttls" if start else "tls",
        }
    if a["auth"] == "oauth2":
        secret = {k: data.get(k, "") for k in ["client_id", "client_secret"]}
        require(
            secret["client_id"] and (provider != "gmail" or secret["client_secret"]),
            "OAUTH_CONFIG",
            "请填写桌面应用客户端信息，Google 需同时填写客户端密钥。",
        )
        authorize(a, secret)
    else:
        password = data.get("password") if a["auth"] == "password" else data.get("auth_code")
        require(password, "MISSING_SECRET", "请填写对应的密码或客户端授权码。")
        if provider == "gmail" and a["auth"] == "app_password":
            password = password.replace(" ", "")
            require(password, "MISSING_SECRET", "请输入 Google 应用专用密码。")
        secret = {"password": password, "username": data.get("username") or address}
    return secret


def verify(a, secret, service):
    tests = {}
    for key in (a["protocol"], "smtp") if service == "both" else (service,):
        require(key in (a["protocol"], "smtp"), "PROTOCOL", "当前账户没有配置该收信协议。")
        try:
            with connect(a, secret, key):
                tests[key] = "ok"
        except MailError as exc:
            tests[key] = {"code": exc.code, "reason": str(exc)}
    if any(x != "ok" for x in tests.values()):
        reasons = " ".join(
            f"{k.upper()} " + ("验证通过。" if v == "ok" else v["reason"]) for k, v in tests.items()
        )
        raise MailError("LOGIN_FAILED", reasons, checks=tests)
    return tests


def login(a, p):
    data, stamps = read_form(a, p)
    updated = copy.deepcopy(a)
    secret = configure(updated, data)
    tests = verify(updated, secret, "both")
    updated["credential"] = st.seal(secret)
    updated.pop("pending")
    updated["enabled"] = True
    st.save(updated)
    left = []
    for path, expected in stamps.items():
        try:
            if (
                path.resolve() != path
                or not st.plain_file(path)
                or not hmac.compare_digest(st.digest(path.read_bytes()), expected)
            ):
                left.append(str(path))
            else:
                path.unlink()
        except OSError:
            left.append(str(path))
    try:
        next(iter(stamps)).parent.rmdir()
    except OSError:
        pass
    return {
        **public(updated),
        "checks": tests,
        "cleanup_pending": left,
        "note": "账户已保存，仍有临时文件需要手动清理。" if left else "登录成功，临时文件已删除。",
    }


def credentials(a):
    require(a.get("enabled"), "DISABLED", "账户已停用。")
    return refresh(a, st.unseal(a.get("credential")))


def manage(action, a, p):
    if action == "get_account":
        return {**public(a), **a.get("pending", {})}
    if action == "prepare_login":
        return prepare(a, p)
    if action == "login":
        try:
            return login(a, p)
        except MailError as exc:
            exc.data.update(files_retained=True, retry="保留原模板，更正后使用同一组路径重新登录。")
            raise
    if action == "test_account":
        return {"checks": verify(a, credentials(a), p.get("service", "both"))}
    if action == "remove_account":
        st.save(a, remove=True)
        return {"removed": True, "unsubmitted_files": list(a.get("pending", {}).values())}
    require(
        action == "update_account" and set(p) <= {"signature", "display_name", "name", "enabled"},
        "ACTION",
        "账户操作无效。",
    )
    a.update(p)
    st.save(a)
    return public(a)
