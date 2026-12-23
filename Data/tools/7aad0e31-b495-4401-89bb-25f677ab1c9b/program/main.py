"""Standalone Tiance email tool. Standard stdin_json / stdout_json entry."""

from __future__ import annotations

import json

import accounts
import drafts
import mail_store as st
from mail_store import MailError, require
from mailboxes import mailbox
from reader import read_action
from tiance_runtime import run_tool

ACCOUNT_ACTIONS = {
    "get_account",
    "prepare_login",
    "login",
    "update_account",
    "test_account",
    "remove_account",
}
DRAFT_ACTIONS = {
    "create_draft",
    "update_draft",
    "list_drafts",
    "get_draft",
    "preview_draft",
    "delete_draft",
    "send",
}
FOLDERS = {"list_folders", "create_folder", "rename_folder", "delete_folder"}
ORGANIZE = {"mark", "move", "copy", "trash", "archive", "restore"}


def route(payload):
    action = payload["action"]
    p = payload["parameters"]
    aid = payload.get("account_id")
    schema = json.loads((st.ROOT / ".tool/input.schema.json").read_text(encoding="utf-8-sig"))
    require(
        action in schema["properties"]["action"]["enum"] and isinstance(p, dict),
        "BAD_REQUEST",
        "操作或参数无效。",
    )
    spec = schema["$defs"][action]
    require(
        p.keys() <= spec["properties"].keys() and set(spec.get("required", [])) <= p.keys(),
        "BAD_REQUEST",
        "请检查操作所需的参数。",
    )
    for k, v in p.items():
        rule = spec["properties"][k]
        if "enum" in rule:
            require(v in rule["enum"], "BAD_REQUEST", "参数取值无效。")
        if "const" in rule:
            require(v is rule["const"], "BAD_REQUEST", "请确认此操作。")
    if action in ("list_accounts", "add_account"):
        require("account_id" not in payload, "BAD_REQUEST", "首次添加或列出账户不应传账户 ID。")
        if action == "add_account":
            return accounts.new(p)
        return {
            "accounts": [
                accounts.public(a)
                for a in st.accounts().values()
                if "enabled" not in p or a["enabled"] == p["enabled"]
            ]
        }
    require(isinstance(aid, str) and aid, "ACCOUNT_REQUIRED", "请先用 list_accounts 核对账户 ID。")
    with st.locked(aid):
        a = st.account(aid)
        if action in ACCOUNT_ACTIONS:
            return accounts.manage(action, a, p)
        secret = accounts.credentials(a)
        if action in DRAFT_ACTIONS:
            return drafts.run(a, secret, action, p)
        with mailbox(a, secret) as client:
            if action in FOLDERS:
                return client.folder_action(action, p)
            if action in ORGANIZE:
                return client.organize(action, p)
            return read_action(client, action, p)


def run(payload):
    try:
        data = route(payload)
        if payload.get("account_id"):
            data["account_id"] = payload["account_id"]
        return {"ok": True, "data": data}
    except MailError as e:
        return {"ok": False, "code": e.code, "error": str(e), "data": e.data}
    except (KeyError, TypeError, ValueError, AttributeError, IndexError):
        return {
            "ok": False,
            "code": "INVALID_INPUT",
            "error": "请检查所选操作、字段、文件编码和邮件格式。",
        }
    except OSError:
        return {
            "ok": False,
            "code": "IO_FAILED",
            "error": "文件或网络操作未完成，请检查路径、读写权限及网络。",
        }
    except Exception:  # noqa: BLE001 - never expose private message or auth data from a library exception
        return {"ok": False, "code": "MAIL_ERROR", "error": "邮件操作遇到异常，请先核实执行状态再重试。"}


if __name__ == "__main__":
    run_tool(run)
