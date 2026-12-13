from contextlib import nullcontext
from datetime import datetime, timezone
import json
import ssl
import urllib.error
import unittest
from unittest.mock import MagicMock, patch

import managed_sync as managed


class ManagedSyncTests(unittest.TestCase):
    def setUp(self):
        self.policy = {
            "enabled": True, "start": 420, "end": 1380, "days": list(range(7)),
            "interval": 30, "disabledGroups": [], "senderRoles": [],
            "scope": {"school": "", "campus": "", "grade": "", "major": "", "class": "",
                      "ownRoles": [], "excludePhrases": []},
            "rules": {
                "extraHomework": [], "extraExam": [], "extraSignup": [],
                "extraActivity": [], "ignorePhrases": [],
                "associationSeconds": 180, "duplicateWindowDays": 7,
            },
        }
        self.config = {"site": "https://dorm-os-dk9.pages.dev", "chats": ["高数", "制图"], "tokenDpapi": "synthetic"}
        self.key = b"local-test"
        group_key = lambda label: managed.bridge.fingerprint(self.key, "chat", label)
        self.first, self.second = group_key("高数"), group_key("制图")

    def test_redirect_handler_never_forwards_device_token(self):
        from urllib.request import Request
        handler = managed.NoRedirect()
        request = Request(
            "https://dorm.0701000.xyz/api/v1/wechat/control",
            headers={"Authorization": "Bearer secret"},
        )
        self.assertIsNone(handler.redirect_request(
            request, None, 302, "Found", {}, "https://attacker.invalid/collect"
        ))

    def test_wechat_cloud_uses_standalone_control_endpoint(self):
        config = {**self.config, "site": managed.bridge.WECHAT_CLOUD_SITE}
        response = MagicMock()
        response.__enter__.return_value = response
        response.status = 200
        response.headers = {"Content-Type": "application/json"}
        response.read.return_value = b'{"revision":1}'
        with patch.object(managed.urllib.request, "build_opener") as build:
            build.return_value.open.return_value = response
            self.assertEqual(managed.request(config, "wxu_" + "q" * 43, {"op": "poll"}), {"revision": 1})
        request = build.return_value.open.call_args.args[0]
        self.assertEqual(request.full_url, managed.bridge.WECHAT_CLOUD_SITE + "/v1/devices/me/control")

    def test_legacy_school_control_route_remains_unchanged(self):
        response = MagicMock()
        response.__enter__.return_value = response
        response.status = 200
        response.headers = {"Content-Type": "application/json"}
        response.read.return_value = b'{"revision":1}'
        with patch.object(managed.urllib.request, "build_opener") as build:
            build.return_value.open.return_value = response
            managed.request(self.config, "wxu_" + "q" * 43, {"op": "poll"})
        request = build.return_value.open.call_args.args[0]
        self.assertEqual(request.full_url, self.config["site"] + "/api/v1/wechat/control")

    def test_wechat_cloud_pairing_validates_and_sends_only_to_fixed_endpoint(self):
        response = MagicMock()
        response.__enter__.return_value = response
        response.status = 201
        response.headers = {"Content-Type": "application/json"}
        device_id = "wxd_" + "a" * 24
        token = "wxu_" + "b" * 43
        response.read.return_value = json.dumps({
            "ok": True,
            "device": {"id": device_id, "name": "Windows PC"},
            "deviceToken": token,
        }).encode("utf-8")
        code = "c" * 43
        with patch.object(managed.bridge.urllib.request, "build_opener") as build:
            build.return_value.open.return_value = response
            self.assertEqual(
                managed.bridge.pair_with_wechat_cloud(code, "Windows PC"),
                (device_id, token),
            )
        request = build.return_value.open.call_args.args[0]
        self.assertEqual(request.full_url, managed.bridge.WECHAT_CLOUD_SITE + "/v1/devices/pair")
        self.assertEqual(json.loads(request.data), {"pairingCode": code, "deviceName": "Windows PC"})

    def test_invalid_pairing_code_is_rejected_before_network_request(self):
        with patch.object(managed.bridge.urllib.request, "build_opener") as build:
            with self.assertRaises(managed.bridge.BridgeError):
                managed.bridge.pair_with_wechat_cloud("not-a-valid-code", "Windows PC")
        build.assert_not_called()

    def test_schedule_uses_beijing_weekday_and_interval(self):
        when = datetime(2026, 11, 29, 23, 0, tzinfo=timezone.utc)
        self.policy["days"] = [0]
        self.assertEqual(managed.schedule_slot(self.policy, when), ("2026-11-30", 0, True))
        self.assertFalse(managed.schedule_slot(self.policy, when.replace(minute=15))[2])
        self.assertIsNone(managed.schedule_slot(self.policy, when.replace(day=28)))

    def test_policy_poll_retries_tls_disconnect(self):
        response = MagicMock()
        response.__enter__.return_value = response
        response.status = 200
        response.headers = {"Content-Type": "application/json"}
        response.read.return_value = b'{"revision": 3}'
        with patch.object(managed.urllib.request, "build_opener") as build, patch("time.sleep"):
            attempt = build.return_value.open
            attempt.side_effect = [urllib.error.URLError(ssl.SSLEOFError("disconnected")), response]
            self.assertEqual(managed.request(self.config, "test", {"op": "poll"}), {"revision": 3})
            self.assertEqual(attempt.call_count, 2)

    def test_auth_failure_and_report_disconnect_are_not_retried(self):
        for op, error in (
            ("poll", urllib.error.HTTPError(self.config["site"], 403, "", {}, None)),
            ("report", urllib.error.URLError(ssl.SSLEOFError("disconnected"))),
        ):
            with self.subTest(op=op), patch.object(managed.urllib.request, "build_opener") as build:
                attempt = build.return_value.open
                attempt.side_effect = error
                with self.assertRaises(managed.bridge.BridgeError):
                    managed.request(self.config, "test", {"op": op})
                self.assertEqual(attempt.call_count, 1)

    def test_running_report_without_command_retries_but_claim_does_not(self):
        for command, expected in ((0, 2), (7, 1)):
            with self.subTest(command=command), patch.object(
                managed.urllib.request, "build_opener"
            ) as build, patch("time.sleep"):
                attempt = build.return_value.open
                response = MagicMock()
                response.__enter__.return_value = response
                response.status = 200
                response.headers = {"Content-Type": "application/json"}
                response.read.return_value = b'{"acknowledged":true}'
                attempt.side_effect = [urllib.error.URLError(ConnectionResetError()), response]
                payload = {"op": "report", "state": "running", "request": command}
                if command:
                    with self.assertRaises(managed.bridge.BridgeError):
                        managed.request(self.config, "test", payload)
                else:
                    self.assertTrue(managed.request(self.config, "test", payload)["acknowledged"])
                self.assertEqual(attempt.call_count, expected)

    def test_completion_report_retries_only_failure_before_request(self):
        response = MagicMock()
        response.__enter__.return_value = response
        response.status = 200
        response.headers = {"Content-Type": "application/json"}
        response.read.return_value = b'{"acknowledged":true}'
        with patch.object(managed.urllib.request, "build_opener") as build, patch("time.sleep"):
            attempt = build.return_value.open
            attempt.side_effect = [
                urllib.error.URLError(managed.ControlConnectError("TLS disconnected")),
                response,
            ]
            self.assertTrue(managed.request(
                self.config, "test", {"op": "report", "state": "complete", "request": 0}
            )["acknowledged"])
            self.assertEqual(attempt.call_count, 2)

    def test_group_pause_and_local_stop(self):
        self.policy["disabledGroups"] = [self.second]
        history = []

        def request(_config, _token, payload):
            history.append(payload)
            if payload["op"] == "poll":
                return {"revision": 3, "policy": self.policy, "request": 0}
            return {"acknowledged": True}

        with patch.object(managed, "managed_lock", return_value=nullcontext()), \
                patch.object(managed, "local_settings", return_value={"active": True}) as local, \
                patch.object(managed, "request", side_effect=request), \
                patch.object(managed.bridge, "opened", return_value=b"wxu_" + b"q" * 43), \
                patch.object(managed.bridge, "read_state", return_value={"制图": 99}), \
                patch.object(managed.bridge, "save_json"), \
                patch.object(managed.bridge, "extract_groups", return_value=([], {"制图": 99}, [])) as read, \
                patch.object(managed.bridge, "sync_to_ticktick") as upload:
            managed.run(self.config, self.key, "sync")
            self.assertEqual(read.call_args.args[0]["chats"], ["高数"])
            self.assertEqual(upload.call_args.args[2]["制图"], 99)
            self.assertEqual(history[-1]["counts"], {self.first: 0})
            local.return_value = {"active": False}
            read.reset_mock()
            upload.reset_mock()
            managed.run(self.config, self.key, "sync")
            read.assert_not_called()
            upload.assert_not_called()
            self.assertEqual(history[-1]["state"], "local_off")

    def test_managed_preview_shows_candidate_details_without_upload_or_checkpoint(self):
        record = {
            "chatKey": self.first, "chatLabel": "高数", "senderName": "张老师",
            "sentAt": "2026-11-30 18:20:00", "kind": "homework",
            "title": "周五前提交实验报告",
            "deadline": {"precision": "date", "date": "2026-12-04"},
            "action": "create",
        }
        history = []

        def request(_config, _token, payload):
            history.append(payload)
            return {"revision": 3, "policy": self.policy, "request": 0}

        with patch.object(managed, "managed_lock", return_value=nullcontext()), \
                patch.object(managed, "local_settings", return_value={"active": True}), \
                patch.object(managed, "request", side_effect=request), \
                patch.object(managed.bridge, "opened", return_value=b"wxu_" + b"q" * 43), \
                patch.object(managed.bridge, "read_state", return_value={}), \
                patch.object(managed.bridge, "extract_groups",
                             return_value=([record], {}, [])), \
                patch.object(managed.bridge, "print_preview") as preview, \
                patch.object(managed.bridge, "sync_to_ticktick") as upload, \
                patch.object(managed.bridge, "save_json") as save:
            managed.run(self.config, self.key, "preview")

        preview.assert_called_once_with([record])
        upload.assert_not_called()
        save.assert_not_called()
        self.assertEqual(history, [{"op": "poll", "groups": [
            {"key": self.first, "label": "高数"}, {"key": self.second, "label": "制图"}
        ]}])


    def test_managed_audit_uses_read_only_path_without_checkpoint_or_report(self):
        record = {
            "chatKey": self.first, "chatLabel": "高数", "senderName": "张老师",
            "sentAt": "2026-11-30 18:20:00", "kind": "homework",
            "title": "周五前提交实验报告",
            "deadline": {"precision": "date", "date": "2026-12-04"},
            "action": "create",
        }
        history = []
        def request(_config, _token, payload):
            history.append(payload)
            return {"revision": 3, "policy": self.policy, "request": 0}
        with (
            patch.object(managed, "managed_lock", return_value=nullcontext()),
            patch.object(managed, "local_settings", return_value={"active": True}),
            patch.object(managed, "request", side_effect=request),
            patch.object(managed.bridge, "opened", return_value=b"wxu_" + b"q" * 43),
            patch.object(managed.bridge, "read_state", return_value={}),
            patch.object(managed.bridge, "extract_groups", return_value=([record], {}, [])),
            patch.object(managed.bridge, "audit_to_ticktick") as audit,
            patch.object(managed.bridge, "sync_to_ticktick") as upload,
            patch.object(managed.bridge, "save_json") as save,
        ):
            self.assertEqual(managed.run(self.config, self.key, "audit"), 0)
        audit.assert_called_once()
        self.assertEqual(audit.call_args.args[1], [record])
        upload.assert_not_called()
        save.assert_not_called()
        self.assertEqual(history, [{"op": "poll", "groups": [
            {"key": self.first, "label": "高数"},
            {"key": self.second, "label": "制图"},
        ]}])

    def test_partial_group_failure_reports_read_error_after_successful_ticktick_sync(self):
        history = []

        def request(_config, _token, payload):
            history.append(payload)
            if payload["op"] == "poll":
                return {"revision": 3, "policy": self.policy, "request": 0}
            return {"acknowledged": True}

        notes = ["群读取失败：制图；保留旧游标（BridgeError）"]
        with patch.object(managed, "managed_lock", return_value=nullcontext()), \
                patch.object(managed, "local_settings", return_value={"active": True}), \
                patch.object(managed, "request", side_effect=request), \
                patch.object(managed.bridge, "opened", return_value=b"wxu_" + b"q" * 43), \
                patch.object(managed.bridge, "read_state", return_value={}), \
                patch.object(managed.bridge, "extract_groups",
                             return_value=([], {"高数": 100, "制图": 200}, notes)), \
                patch.object(managed.bridge, "sync_to_ticktick") as upload, \
                patch.object(managed.bridge, "save_json"):
            managed.run(self.config, self.key, "sync")

        upload.assert_called_once()
        reports = [item for item in history if item["op"] == "report"]
        self.assertEqual(reports[-1]["state"], "read_error")
        self.assertEqual(reports[-1]["counts"], {})

    def test_attachment_queue_failure_is_after_text_and_cloud_receipt(self):
        events = []
        conf = {**self.config, "site":managed.bridge.WECHAT_CLOUD_SITE}
        record = {"candidateKey":"c","chatKey":self.first,"scopeStatus":"in_scope",
                  "attachments":[{"name":"test.pdf","_relaySource":{"group":self.first,"message":"x"*43,
                    "root":"local-private-path","name":"test.pdf","md5":"f"*32,"sent":1797000000}}]}
        def request(_c, _t, payload):
            if payload["op"] == "poll":
                return {"revision":3,"policy":self.policy,"request":0}
            events.append(payload["state"])
            return {"acknowledged":True}
        def sync(_config, recs, cursor, **kwargs):
            assert "_relaySource" not in recs[0]["attachments"][0]
            assert kwargs.get("capture_attachment_targets") is True
            events.append("text_committed")
            return {"attachmentTargets":{"c":("project","task")}}
        def broken(jobs, group, _token):
            assert jobs[0]["group"] == group and jobs[0]["task"] == "task"
            events.append("attachment_attempt")
            raise PermissionError("synthetic")
        with (
            patch.object(managed, "managed_lock", return_value=nullcontext()),
            patch.object(managed, "local_settings", return_value={"active":True,"attachmentRelayEnabled":True,"attachmentRelayGroup":self.first}),
            patch.object(managed, "request", side_effect=request),
            patch.object(managed, "schedule_slot", return_value=None),
            patch.object(managed.bridge, "opened", return_value=b"wxu_" + b"q" * 43),
            patch.object(managed.bridge, "read_state", return_value={}),
            patch.object(managed.bridge, "extract_groups", return_value=([record],{},[])),
            patch.object(managed.bridge, "sync_to_ticktick", side_effect=sync),
            patch("attachment_queue.AttachmentQueue.run",side_effect=broken),
        ):
            self.assertEqual(managed.run(conf,self.key,"sync"),0)
        self.assertEqual(events,["running","text_committed","complete","attachment_attempt"])

    def test_slot_checkpoint_failure_does_not_skip_final_cloud_receipt(self):
        history = []

        def request(_config, _token, payload):
            history.append(payload)
            if payload["op"] == "poll":
                return {"revision": 3, "policy": self.policy, "request": 0}
            return {"acknowledged": True}

        def save_json(path, _value):
            if path == managed.CONTROL:
                raise PermissionError("synthetic slot write failure")

        with (
            patch.object(managed, "managed_lock", return_value=nullcontext()),
            patch.object(managed, "local_settings", return_value={"active": True}),
            patch.object(managed, "request", side_effect=request),
            patch.object(managed, "schedule_slot", return_value=("2026-12-03", 0, True)),
            patch.object(managed.bridge, "opened", return_value=b"wxu_" + b"q" * 43),
            patch.object(managed.bridge, "read_state", return_value={}),
            patch.object(managed.bridge, "extract_groups", return_value=([], {}, [])),
            patch.object(managed.bridge, "sync_to_ticktick") as sync,
            patch.object(managed.bridge, "save_json", side_effect=save_json),
        ):
            self.assertEqual(managed.run(self.config, self.key, "sync"), 0)

        sync.assert_called_once()
        reports = [item for item in history if item["op"] == "report"]
        self.assertEqual(reports[-1]["state"], "complete")
        self.assertEqual(reports[-1]["counts"], {self.first: 0, self.second: 0})

    def test_invalid_policy_refused_before_reading(self):
        self.policy["interval"] = 1
        with self.assertRaises(managed.bridge.BridgeError):
            managed.verify_policy({"revision": 1, "policy": self.policy, "request": 0})

    def test_legacy_main_policy_is_normalized_with_safe_defaults(self):
        legacy = {
            key: self.policy[key]
            for key in ("enabled", "days", "start", "end", "interval", "disabledGroups")
        }
        normalized = managed.verify_policy({"revision": 1, "policy": legacy, "request": 0})
        self.assertEqual(normalized["senderRoles"], [])
        self.assertEqual(normalized["scope"], {
            "school": "", "campus": "", "grade": "", "major": "", "class": "",
            "ownRoles": [], "excludePhrases": [],
        })
        self.assertEqual(normalized["rules"], {
            "extraHomework": [], "extraExam": [], "extraSignup": [],
            "extraActivity": [], "ignorePhrases": [],
            "associationSeconds": 180, "duplicateWindowDays": 7,
        })

    def test_intermediate_policy_without_scope_gets_default_scope(self):
        intermediate = {key: value for key, value in self.policy.items() if key != "scope"}
        normalized = managed.verify_policy({"revision": 1, "policy": intermediate, "request": 0})
        self.assertEqual(normalized["scope"]["ownRoles"], [])
        self.assertEqual(normalized["rules"], self.policy["rules"])

    def test_partial_policy_schema_is_rejected(self):
        partial = {key: value for key, value in self.policy.items() if key not in {"scope", "rules"}}
        with self.assertRaises(managed.bridge.BridgeError):
            managed.verify_policy({"revision": 1, "policy": partial, "request": 0})

    def test_scope_policy_is_required_and_validated(self):
        self.assertEqual(managed.verify_policy({"revision": 1, "policy": self.policy, "request": 0}), self.policy)
        invalid = {**self.policy, "scope": {**self.policy["scope"], "ownRoles": [""]}}
        with self.assertRaises(managed.bridge.BridgeError):
            managed.verify_policy({"revision": 1, "policy": invalid, "request": 0})