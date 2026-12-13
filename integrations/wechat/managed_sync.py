"""Opt-in control of the existing collector. The remote protocol cannot add groups or run commands."""
from contextlib import contextmanager
from datetime import datetime
from http.client import HTTPSConnection
import json
import re
import ssl
import sys
import time
import urllib.error
import urllib.request

import collector as bridge
from http_utils import NoRedirect

CONTROL = bridge.CONFIG.with_name("xiaoxu-management.json")
LOCK = bridge.CONFIG.with_name("xiaoxu-management.lock")
KEY = re.compile(r"^[A-Za-z0-9_-]{43}$")
INTERVALS = {15, 30, 45, 60, 90, 120}


class ControlConnectError(OSError):
    """A transient error before any control request bytes could be sent."""


class ControlConnection(HTTPSConnection):
    def connect(self):
        try:
            super().connect()
        except (TimeoutError, ConnectionError, ssl.SSLEOFError) as exc:
            raise ControlConnectError(type(exc).__name__) from exc


class ControlHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(ControlConnection, req, context=self._context)


def local_settings():
    try:
        data = json.loads(CONTROL.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError) as exc:
        raise bridge.BridgeError("网页管理本地设置无法读取；本轮未采集。") from exc
    if not isinstance(data, dict) or type(data.get("active")) is not bool:
        raise bridge.BridgeError("网页管理本地设置无效；本轮未采集。")
    return data


@contextmanager
def managed_lock():
    if sys.platform != "win32":
        raise bridge.BridgeError("网页管理的设备执行仅支持 Windows。")
    import msvcrt
    LOCK.parent.mkdir(parents=True, exist_ok=True)
    with LOCK.open("a+b") as stream:
        stream.seek(0)
        try:
            msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            raise bridge.BridgeError("本机已有校序微信采集正在运行。") from None
        try:
            yield
        finally:
            stream.seek(0)
            msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)


def configure(active):
    with managed_lock():
        previous = local_settings() or {}
        bridge.save_json(CONTROL, {**previous, "active": active})
    print("已启用网页管理；下次采集检查会同步已授权群。" if active else
          "已在电脑端停止微信采集；网页无法覆盖此设置。")


def request(config, token, payload):
    base = bridge.validate_site(config["site"])
    path = "/v1/devices/me/control" if base == bridge.WECHAT_CLOUD_SITE else "/api/v1/wechat/control"
    url = base + path
    req = urllib.request.Request(
        url, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"), method="POST",
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json",
                 "Accept": "application/json", "User-Agent": "Xiaoxu-Desktop-Connector/1.0"})
    opener = urllib.request.build_opener(NoRedirect(), ControlHTTPSHandler())
    # Running without a command refreshes status without claiming work or appending history.
    repeatable = payload.get("op") == "poll" or (
        payload.get("op") == "report" and payload.get("state") == "running" and payload.get("request") == 0
    )
    for attempt in range(3):
        try:
            with opener.open(req, timeout=12) as response:
                if response.status != 200 or "application/json" not in response.headers.get("Content-Type", ""):
                    raise bridge.BridgeError("云端管理接口尚不可用。")
                value = json.loads(response.read(24000))
            break
        except urllib.error.HTTPError as exc:
            code = exc.code
            exc.close()
            if not repeatable or code not in (502, 503, 504) or attempt == 2:
                raise bridge.BridgeError(f"微信云端控制接口返回 HTTP {code}。") from None
        except OSError as exc:
            reason = exc.reason if isinstance(exc, urllib.error.URLError) else exc
            safe_retry = isinstance(reason, ControlConnectError) or (
                repeatable and isinstance(reason, (TimeoutError, ConnectionError, ssl.SSLEOFError))
            )
            if not safe_retry or attempt == 2:
                raise bridge.BridgeError(f"微信云端控制接口连接失败（{type(reason).__name__}）。") from None
        except ValueError:
            raise bridge.BridgeError("云端管理回执不是有效 JSON。") from None
        time.sleep(attempt + 1)
    if not isinstance(value, dict):
        raise bridge.BridgeError("云端管理回执格式无效；本轮未继续。")
    return value


def verify_policy(value):
    policy = value.get("policy")
    rev, pending = value.get("revision"), value.get("request")
    if not isinstance(policy, dict) or type(rev) is not int or rev < 1 or type(pending) is not int or pending < 0:
        raise bridge.BridgeError("云端采集策略无效。")

    # Backward compatibility with the already-deployed main-branch control API.
    # Its original policy contract contains only the six scheduling/group fields.
    # Fill the newer optional rule/scope fields with the same safe defaults used
    # by the current server; reject partial or unknown schema combinations.
    base_keys = {"enabled", "days", "start", "end", "interval", "disabledGroups"}
    role_rule_keys = base_keys | {"senderRoles", "rules"}
    current_keys = role_rule_keys | {"scope"}
    policy_keys = set(policy)
    if policy_keys == base_keys:
        policy = {
            **policy,
            "senderRoles": [],
            "scope": {
                "school": "", "campus": "", "grade": "", "major": "", "class": "",
                "ownRoles": [], "excludePhrases": [],
            },
            "rules": {
                "extraHomework": [], "extraExam": [], "extraSignup": [],
                "extraActivity": [], "ignorePhrases": [],
                "associationSeconds": 180, "duplicateWindowDays": 7,
            },
        }
    elif policy_keys == role_rule_keys:
        policy = {
            **policy,
            "scope": {
                "school": "", "campus": "", "grade": "", "major": "", "class": "",
                "ownRoles": [], "excludePhrases": [],
            },
        }
    elif policy_keys != current_keys:
        raise bridge.BridgeError("云端采集策略版本不兼容；本轮未读取群聊。")

    days, disabled = policy.get("days"), policy.get("disabledGroups")
    start, end, interval = policy.get("start"), policy.get("end"), policy.get("interval")
    sender_roles, rules, scope = policy.get("senderRoles"), policy.get("rules"), policy.get("scope")
    role_values = {"teacher", "class_rep", "monitor", "student", "other"}
    scope_keys = {"school", "campus", "grade", "major", "class", "ownRoles", "excludePhrases"}
    rule_keys = {"extraHomework", "extraExam", "extraSignup", "extraActivity",
                 "ignorePhrases", "associationSeconds", "duplicateWindowDays"}
    def valid_list(value, limit, length):
        return (isinstance(value, list) and len(value) <= limit and
                all(isinstance(item, str) and item and item == item.strip() and len(item) <= length
                    and not any(ord(ch) < 32 or ord(ch) == 127 for ch in item) for item in value) and
                len({item.casefold() for item in value}) == len(value))
    def valid_scope(value):
        if not isinstance(value, dict) or set(value) != scope_keys:
            return False
        text_keys = ("school", "campus", "grade", "major", "class")
        return (all(isinstance(value.get(key), str) and value[key] == value[key].strip()
                    and len(value[key]) <= 80 and not any(ord(ch) < 32 or ord(ch) == 127 for ch in value[key])
                    for key in text_keys)
                and valid_list(value.get("ownRoles"), 20, 40)
                and valid_list(value.get("excludePhrases"), 40, 80))
    if (type(policy.get("enabled")) is not bool or not isinstance(days, list) or not 1 <= len(days) <= 7
            or not all(type(day) is int and 0 <= day <= 6 for day in days)
            or type(start) is not int or type(end) is not int or not 0 <= start <= end <= 1425
            or start % 15 or end % 15 or type(interval) is not int or interval not in INTERVALS
            or not isinstance(disabled, list) or len(disabled) > 36
            or not all(isinstance(key, str) and KEY.fullmatch(key) for key in disabled)
            or not isinstance(sender_roles, list) or len(sender_roles) > 100
            or not valid_scope(scope)
            or not all(isinstance(item, dict) and set(item) == {"groupKey", "senderName", "role"}
                       and isinstance(item.get("groupKey"), str) and KEY.fullmatch(item["groupKey"])
                       and isinstance(item.get("senderName"), str) and item["senderName"]
                       and len(item["senderName"]) <= 80 and item["senderName"] == item["senderName"].strip()
                       and item["role"] in role_values for item in sender_roles)
            or not isinstance(rules, dict) or set(rules) != rule_keys
            or any(not valid_list(rules.get(key), 40, 80 if key == "ignorePhrases" else 48)
                   for key in rule_keys if key in {"extraHomework", "extraExam", "extraSignup", "extraActivity", "ignorePhrases"})
            or type(rules.get("associationSeconds")) is not int or rules["associationSeconds"] not in (60, 120, 180, 300)
            or type(rules.get("duplicateWindowDays")) is not int or rules["duplicateWindowDays"] not in (3, 7, 14)):
        raise bridge.BridgeError("云端采集策略无效。")
    return policy


def schedule_slot(policy, now):
    now = now.astimezone(bridge.CHINA)
    minute = now.hour * 60 + now.minute
    if now.weekday() not in policy["days"] or not policy["start"] <= minute <= policy["end"]:
        return None
    index = (minute - policy["start"]) // policy["interval"]
    return now.date().isoformat(), index, (minute - policy["start"]) % policy["interval"] < 15


def run(config, secret, mode):
    with managed_lock():
        local = local_settings()
        if local is None:
            raise bridge.BridgeError("网页管理尚未在此电脑开启。")
        token = bridge.opened(config["tokenDpapi"]).decode("utf-8")
        if not bridge.TOKEN.fullmatch(token):
            raise bridge.BridgeError("本地设备凭据无效。")
        groups = {bridge.fingerprint(secret, "chat", name): name for name in config["chats"]}
        roster = [{"key": key, "label": bridge.contract_text(bridge.redact_message(name), 80) or "已授权群"}
                  for key, name in groups.items()]
        info = request(config, token, {"op": "poll", "groups": roster})
        policy = verify_policy(info)

        def report(state, pending=0, counts=None):
            response = request(config, token, {"op": "report", "revision": info["revision"],
                                                "state": state, "request": pending, "counts": counts or {}})
            if response.get("acknowledged") is not True:
                raise bridge.BridgeError("未收到云端状态确认。")

        selected = {key: name for key, name in groups.items() if key not in policy["disabledGroups"]}
        if not local["active"] or not policy["enabled"] or not selected:
            report("local_off" if not local["active"] else "paused")
            print("采集已暂停；本轮未读取群聊。")
            return 0
        slot = schedule_slot(policy, datetime.now(bridge.CHINA))
        slot_key = list(slot[:2]) + [info["revision"]] if slot else None
        pending = info["request"] if slot else 0
        if mode == "scheduled" and (not slot or not pending and (not slot[2] or local.get("slot") == slot_key)):
            report("waiting")
            return 0
        scan_config = {**config, "chats": list(selected.values()), "senderRoles": policy["senderRoles"], "rules": policy["rules"], "scope": policy["scope"]}
        if mode in ("preview", "audit"):
            records, _, notes = bridge.extract_groups(scan_config, secret, bridge.read_state())
            for note in notes:
                print(note)
            if mode == "preview":
                bridge.print_preview(records)
            else:
                bridge.audit_to_ticktick(scan_config, records)
            return 0
        from attachment_queue import AttachmentQueue, enabled_group, jobs_for, strip_sources
        relay_group = (enabled_group(local, selected)
                       if config.get("site") == bridge.WECHAT_CLOUD_SITE else None)
        report("running", pending)
        try:
            records, next_state, notes = bridge.extract_groups(scan_config, secret, bridge.read_state(),
                **({"relay_group": relay_group} if relay_group else {}))
        except Exception:
            report("read_error")
            raise bridge.BridgeError("本地采集失败；请在电脑核查微信登录和授权群。") from None
        for note in notes:
            print(note)
        candidates = strip_sources(records) if relay_group else []
        try:
            text_result = bridge.sync_to_ticktick(scan_config, records, next_state,
                                   active_chat_keys=selected, retry_review=mode == "sync",
                                   **({"capture_attachment_targets": True} if relay_group else {}))
        except Exception:
            report("upload_error")
            raise bridge.BridgeError("滴答清单同步没有完成；本轮读取游标未推进，可安全重试。") from None
        counts = dict.fromkeys(selected, 0)
        for item in records:
            counts[item["chatKey"]] += 1
        if slot_key:
            try:
                bridge.save_json(CONTROL, {**local, "slot": slot_key})
            except OSError as exc:
                # TickTick and the durable message cursors are already committed.
                # A scheduling hint failure must not suppress the final cloud receipt.
                print(
                    f"微信同步和游标保存已成功，但本地调度槽位保存失败：{type(exc).__name__}",
                    file=sys.stderr,
                )
        read_failed = any(str(note).startswith("群读取失败：") for note in notes)
        try:
            if read_failed:
                report("read_error")
            else:
                report("complete", counts=counts)
        except bridge.BridgeError as exc:
            print(f"滴答同步和游标保存已成功，云端状态回执失败：{exc}", file=sys.stderr)
        if relay_group:
            try:
                queue = AttachmentQueue(CONTROL.with_name("xiaoxu-attachment-relay-queue.json"),
                                        seal=bridge.sealed, unseal=bridge.opened, write_json=bridge.save_json)
                queue.run(jobs_for(candidates, (text_result or {}).get("attachmentTargets", {}), relay_group),
                          relay_group, token)
            except (OSError, ValueError, TypeError, KeyError, bridge.BridgeError):
                print("附件队列暂不可用；文字任务和游标已保存。", file=sys.stderr)
        return 0