from contextlib import nullcontext
from datetime import datetime, timezone
import unittest
from unittest.mock import patch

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

    def test_schedule_uses_beijing_weekday_and_interval(self):
        when = datetime(2026, 11, 29, 23, 0, tzinfo=timezone.utc)
        self.policy["days"] = [0]
        self.assertEqual(managed.schedule_slot(self.policy, when), ("2026-11-30", 0, True))
        self.assertFalse(managed.schedule_slot(self.policy, when.replace(minute=15))[2])
        self.assertIsNone(managed.schedule_slot(self.policy, when.replace(day=28)))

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
