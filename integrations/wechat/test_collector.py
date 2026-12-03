"""仅使用合成消息测试校序电脑桥接，不接触真实微信数据或账号。"""
from contextlib import redirect_stdout
from datetime import datetime, timezone
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, main
from unittest.mock import patch
import importlib.util
import json
import ticktick_mcp

path = Path(__file__).parent / "collector.py"
spec = importlib.util.spec_from_file_location("xiaoxu_bridge_test_target", path)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class CollectorTests(TestCase):
    def test_preview_shows_safe_source_and_candidate_details(self):
        record = {
            "chatLabel": "高数学习群",
            "senderName": "张老师",
            "sentAt": "2026-11-30 18:20:00",
            "kind": "homework",
            "title": "周五前提交实验报告，联系 13812345678",
            "deadline": {"precision": "ambiguous", "expression": "下周"},
            "action": "reschedule",
            "attachments": [{"name": "实验报告模板.docx"}],
            "linkCards": [{"title": "报告提交入口", "url": "https://school.example/submit"}],
        }
        output = StringIO()
        with redirect_stdout(output):
            bridge.print_preview([record])
        rendered = output.getvalue()
        for expected in (
            "高数学习群", "张老师", "2026-11-30 18:20:00", "作业",
            "周五前提交实验报告", "日期待确认：下周", "延期/改期",
            "实验报告模板.docx", "报告提交入口",
            "没有创建滴答任务或推进游标",
        ):
            self.assertIn(expected, rendered)
        self.assertNotIn("13812345678", rendered)
        self.assertNotIn("https://school.example/submit", rendered)

    def test_preview_is_bounded_to_ten_candidates(self):
        records = [
            {"title": f"候选任务 {index}", "deadline": {"precision": "unknown"}}
            for index in range(12)
        ]
        lines = bridge.preview_lines(records)
        self.assertEqual(sum(line.startswith("· ") for line in lines), 10)
        self.assertIn("其余 2 条候选未显示", lines[-1])

    def test_personal_requests_and_completion_reports_are_not_new_tasks(self):
        ts = 1793764800
        for text in (
            "老师电脑登不上学习通了能晚点交作业吗",
            "老师，我昨天已经完成，但忘记交了，希望您能看一下我的作业",
            "老师，我已经提交实验报告了",
            "高数作业什么时候交？",
            "老师，可以延期交作业吗？",
            "老师能不能晚交作业，请允许我明天提交",
        ):
            with self.subTest(text=text):
                self.assertIsNone(bridge.classify(text, ts))

    def test_announcements_are_kept_when_they_contain_questions_or_personal_context(self):
        ts = 1793764800
        for text in (
            "我已经发布作业，请大家明天提交实验报告",
            "作业怎么交？请同学们明天上传到学习通",
            "请大家周五前提交高数作业，都知道了吗？",
            "我已经通知老师，明天考试取消",
            "作业如何提交见附件，周五前交齐",
            "我已经完成批改，大家明天提交实验报告",
            "作业怎么交？请你们周五前提交到学习通",
        ):
            with self.subTest(text=text):
                self.assertIsNotNone(bridge.classify(text, ts))

    def test_opening_time_is_not_a_deadline(self):
        ts = 1793764800
        for text in (
            "我们将于周一开启线上考试板块，现发布本课程后续任务及考试指南",
            "考试开始时间为周一，请阅读指南",
            "线上考试周一至周五开放",
            "周一开始提交实验报告，具体截止时间另行通知",
        ):
            with self.subTest(text=text):
                self.assertEqual(bridge.due_date(text, ts), {"precision": "unknown"})

    def test_explicit_deadline_wins_over_a_later_opening_date(self):
        ts = 1793764800
        self.assertEqual(bridge.due_date("周五前提交实验报告，系统周一开启", ts),
                         {"precision": "date", "date": "2026-11-06"})
        self.assertEqual(bridge.due_date("考试周一开始，周五截止", ts),
                         {"precision": "date", "date": "2026-11-06"})
        self.assertEqual(bridge.due_date("开始时间周一，截止时间周五", ts),
                         {"precision": "date", "date": "2026-11-06"})
        self.assertEqual(bridge.due_date("在周五开始考试之前提交实验报告", ts),
                         {"precision": "date", "date": "2026-11-06"})

    def test_full_extraction_filters_chatter_and_keeps_opening_notice_without_due(self):
        ts = 1793764800
        rows = [
            ("synthetic-shard", 1, ts, "老师能晚点交作业吗"),
            ("synthetic-shard", 2, ts + 400, "我已经完成实验报告了"),
            ("synthetic-shard", 3, ts + 800, "周一开启线上考试板块，请阅读指南"),
        ]
        records, next_state, _ = bridge.extract_groups(
            {"chats": ["合成课程群"]}, b"synthetic-key", {},
            reader=lambda chat, cutoff: iter(rows), now_ts=ts + 900,
        )
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["deadline"], {"precision": "unknown"})
        self.assertIn("开启", records[0]["sourceMessage"])
        self.assertEqual(next_state["合成课程群"], ts + 800)

    def test_classify_and_date(self):
        ts = int(datetime(2026, 11, 4, 4, tzinfo=timezone.utc).timestamp())
        task = bridge.classify("本周提交电工实验报告，11月6日截止", ts)
        self.assertEqual(task["deadline"], {"precision": "date", "date": "2026-11-06"})
        self.assertEqual(task["kind"], "homework")
        self.assertEqual(bridge.classify("今天在教室正常上课", ts), None)
        self.assertEqual(bridge.classify("考试安排另行通知", ts)["kind"], "exam")
        self.assertEqual(bridge.classify("报名信息请查看群公告", ts)["kind"], "signup")
        self.assertEqual(bridge.classify("请预约实验室时段", ts)["kind"], "signup")
        self.assertEqual(bridge.classify("周三参加学院讲座并签到", ts)["kind"], "activity")
        self.assertEqual(bridge.classify("无需提交实验报告", ts)["action"], "cancel")
        self.assertEqual(bridge.due_date("月底前提交", ts), {"precision": "date", "date": "2026-11-30"})
        self.assertEqual(bridge.due_date("明天提交实验报告", ts), {"precision": "date", "date": "2026-11-05"})
        self.assertEqual(bridge.due_date("后天截止", ts), {"precision": "date", "date": "2026-11-06"})
        self.assertEqual(bridge.due_date("3天后提交", ts), {"precision": "date", "date": "2026-11-07"})
        self.assertEqual(bridge.due_date("周五前提交", ts), {"precision": "date", "date": "2026-11-06"})
        self.assertEqual(bridge.due_date("本周一补交", ts), {"precision": "date", "date": "2026-11-02"})
        self.assertEqual(bridge.due_date("下周一截止", ts), {"precision": "date", "date": "2026-11-09"})
        self.assertEqual(bridge.due_date("下周末前完成", ts), {"precision": "date", "date": "2026-11-15"})
        self.assertEqual(bridge.due_date("明天提交，2026年11月8日截止", ts), {"precision": "date", "date": "2026-11-08"})
        self.assertEqual(bridge.due_date("2026-02-30 提交", ts), {"precision": "unknown"})
        self.assertEqual(bridge.due_date("2026年11月8日提交", ts)["date"], "2026-11-08")
        self.assertEqual(bridge.due_date("大后天截止", ts), {"precision": "date", "date": "2026-11-07"})
        self.assertEqual(bridge.due_date("下个月底提交", ts), {"precision": "date", "date": "2026-12-31"})
        self.assertEqual(bridge.due_date("下月末提交", ts), {"precision": "date", "date": "2026-12-31"})
        self.assertEqual(bridge.due_date("下周", ts), {"precision": "ambiguous", "expression": "下周"})
        self.assertEqual(bridge.due_date("本月内提交", ts), {"precision": "ambiguous", "expression": "本月"})
        self.assertEqual(bridge.due_date("明天提交，改到下周一", ts), {"precision": "date", "date": "2026-11-09"})
        self.assertEqual(bridge.due_date("原定11月6日，延期到下周一", ts), {"precision": "date", "date": "2026-11-09"})
        self.assertEqual(bridge.due_date("改到下周一（原定11月6日）", ts), {"precision": "date", "date": "2026-11-09"})
        self.assertEqual(bridge.due_date("更正为2026年12月7日（原截止日期2026年12月4日）", ts),
                         {"precision": "date", "date": "2026-12-07"})
        self.assertEqual(bridge.due_date("延期通知，原定11月6日，新日期尚未公布", ts),
                         {"precision": "unknown"})
        self.assertEqual(bridge.due_date("2027年12月5日截止", ts), {"precision": "date", "date": "2027-12-05"})
        # Short numeric and Chinese date forms use the message's Beijing date
        # to infer the year and remain eligible for absolute-only parsing.
        december_ts = int(datetime(2026, 12, 3, 5, 18, tzinfo=timezone.utc).timestamp())
        for expression in ("12.5日", "12/5", "12月5号", "12月5日"):
            with self.subTest(expression=expression):
                self.assertEqual(
                    bridge.due_date(expression + " 截止", december_ts),
                    {"precision": "date", "date": "2026-12-05"},
                )
        self.assertEqual(
            bridge.due_date("各位同学军事理论课线下作业可以拍照发给我了，截止时间为12.5日",
                            december_ts),
            {"precision": "date", "date": "2026-12-05"},
        )
        self.assertEqual(
            bridge.due_date("12/5 截止", december_ts, absolute_only=True),
            {"precision": "date", "date": "2026-12-05"},
        )
        self.assertEqual(
            bridge.due_date("13.40日截止", december_ts),
            {"precision": "unknown"},
        )
        self.assertEqual(
            bridge._task_subject("周五前提交高数作业"),
            bridge._task_subject("明天提交高数作业"),
        )
        self.assertEqual(
            bridge._task_subject("2026-11-06前提交电气实验报告"),
            bridge._task_subject("2026-11-07前提交电气实验报告"),
        )
        self.assertNotEqual(
            bridge._task_subject("本周提交高数第2章作业"),
            bridge._task_subject("本周提交高数第3章作业"),
        )
        self.assertEqual(bridge.classify("考试已取消", ts)["action"], "cancel")
        self.assertEqual(bridge.classify("电工实验报告延期到下周一", ts)["action"], "reschedule")
        self.assertEqual(bridge.classify("更正：电工实验报告截止日期改为下周二", ts)["action"], "correct")
        self.assertEqual(bridge.classify("不要取消高数作业", ts)["action"], "create")
        self.assertEqual(bridge.classify("未延期电工实验报告", ts)["action"], "create")
        self.assertEqual(bridge.due_date("不要延期，原定11月6日", ts),
                         {"precision": "date", "date": "2026-11-06"})

    def test_task_subject_normalization_handles_relative_date_suffixes(self):
        expected = bridge._task_subject("提交电工实验报告")
        self.assertEqual(bridge._task_subject("3天后前提交电工实验报告"), expected)
        self.assertEqual(bridge._task_subject("3天后之前提交电工实验报告"), expected)

    def test_privacy_redaction(self):
        ts = 1793764800
        task = bridge.classify(
            "提交报告 https://school.example/private?id=123 学号请发 13812345678 "
            "或 example@school.edu 学号202612345678", ts)
        self.assertNotIn("13812345678", task["title"])
        self.assertNotIn("example@school.edu", task["title"])
        self.assertNotIn("school.example", task["title"])
        self.assertNotIn("202612345678", task["title"])
        self.assertLessEqual(len(task["title"]), 120)

    def test_extract_https_links_basics(self):
        self.assertEqual(
            bridge.extract_https_links(
                "实验报告模板 https://course.example/hw/template.zip 请下载"),
            ["https://course.example/hw/template.zip"])
        # Chinese punctuation directly after the URL must not join the URL,
        # and the title keeps the redacted placeholder instead of the link.
        links = bridge.extract_https_links(
            "详情见https://x.example/a，截止前提交。备用：https://x.example/b。")
        self.assertEqual(links, ["https://x.example/a", "https://x.example/b"])
        # Unbalanced markdown-style paren is not part of the URL.
        self.assertEqual(
            bridge.extract_https_links("参考(https://x.example/c)"),
            ["https://x.example/c"])
        self.assertEqual(
            bridge.extract_https_links("括号内(https://x.example/d)后缀"),
            ["https://x.example/d"])
        # http is never accepted, only https.
        self.assertEqual(bridge.extract_https_links("看 http://x.example/e 提交"), [])
        # Embedded credentials make the URL invalid.
        self.assertEqual(
            bridge.extract_https_links("看 https://user:pw@x.example/f 提交"), [])
        self.assertEqual(bridge.extract_https_links("没有链接也要提交"), [])

    def test_extract_https_links_caps_and_dedups(self):
        four = " ".join(f"https://x.example/{i}" for i in range(4))
        self.assertEqual(len(bridge.extract_https_links(four)), 3)
        dup = "https://x.example/same https://x.example/same"
        self.assertEqual(bridge.extract_https_links(dup),
                         ["https://x.example/same"])
        self.assertEqual(bridge.extract_https_links("x" * 600), [])

    def test_classify_keeps_links_out_of_title(self):
        ts = 1793764800
        task = bridge.classify(
            "11月6日前提交报告，模板 https://school.example/hw1 提交", ts)
        self.assertNotIn("school.example", task["title"])
        self.assertIn("[链接]", task["title"])
        self.assertEqual(task["links"], ["https://school.example/hw1"])

    def test_records_carry_links_without_changing_identity(self):
        ts = 1793764800
        secret = b"link-test-secret"
        rows = [("shard/Msg", 7, ts,
                 "11月6日提交实验报告 https://lab.example/report 逾期不收")]
        def reader(name, cutoff):
            yield from rows
        records, _, _ = bridge.extract_groups(
            {"chats": ["群"]}, secret, {}, reader=reader, now_ts=ts + 10)
        self.assertEqual(records[0]["links"], ["https://lab.example/report"])
        self.assertNotIn("lab.example", records[0]["title"])
        base = {**records[0], "links": None}
        def reader_plain(name, cutoff):
            yield ("shard/Msg", 7, ts, "11月6日提交实验报告 逾期不收")
        plain, _, _ = bridge.extract_groups(
            {"chats": ["群"]}, secret, {}, reader=reader_plain, now_ts=ts + 10)
        self.assertEqual(records[0]["candidateKey"], plain[0]["candidateKey"],
                         "links must not change the stable candidate identity")

    def test_ticktick_source_message_is_redacted_but_safe_links_remain(self):
        ts = 1793764800
        secret = b"redaction-test-secret"
        message = (
            "11月6日提交实验报告，电话13800138000，邮箱 x@example.com，"
            "私密链接 https://lab.example/form?access_token=secret，"
            "公开资料 https://lab.example/report"
        )

        def reader(name, cutoff):
            yield ("shard/Msg", 8, ts, message)

        records, _, _ = bridge.extract_groups(
            {"chats": ["课程群"]}, secret, {}, reader=reader, now_ts=ts + 10
        )
        self.assertEqual(records[0]["links"], ["https://lab.example/report"])
        source = records[0]["sourceMessage"]
        self.assertNotIn("13800138000", source)
        self.assertNotIn("x@example.com", source)
        self.assertNotIn("access_token=secret", source)
        self.assertNotIn("lab.example", source)

    def test_cloud_schema_utf16_limits_and_control_characters(self):
        # Python length differs from JS UTF-16 length for emoji/non-BMP glyphs.
        text = "提交报告" + "📘"*85 + chr(1) + "请按时提交"
        task = bridge.classify(text, 1793764800)
        self.assertLessEqual(len(task["title"].encode("utf-16-le")) // 2, 120)
        self.assertNotIn(chr(1), task["title"])

        chat = "专业课程" + "🎓"*42
        def reader(name, cutoff):
            self.assertEqual(name, chat, "look up full chat name, never truncated name")
            yield ("shard", 11, 1793764800, "提交电工报告")

        records, _, _ = bridge.extract_groups(
            {"chats": [chat]}, b"test-device-secret", {},
            reader=reader, now_ts=1793765000
        )
        self.assertEqual(len(records), 1)
        self.assertLessEqual(len(records[0]["chatLabel"].encode("utf-16-le")) // 2, 80)
        self.assertEqual(records[0]["title"], "提交电工报告")

    def test_selected_groups_only_deterministic(self):
        ts = 1793764800
        secret = b"only-local-hmac-test-key"
        cfg = {"chats": ["课程群一"]}
        calls = []
        rows = [
            ("shard-a/Msg_abc", 10, ts, "明天上课正常"),
            ("shard-a/Msg_abc", 11, ts + 1, "11月6日提交电路实验报告"),
            ("shard-b/Msg_abc", 11, ts + 1, "11月7日提交电路实验报告"),
        ]

        def reader(name, cutoff):
            calls.append((name, cutoff))
            yield from rows

        a, cursors, _ = bridge.extract_groups(cfg, secret, {}, reader=reader, now_ts=ts+90)
        b, _, _ = bridge.extract_groups(cfg, secret, {}, reader=reader, now_ts=ts+90)
        self.assertEqual(len(a), 2, "same local ID in distinct source shards must remain distinct")
        self.assertEqual(a, b, "repeat scan generates stable dedup keys")
        self.assertEqual(cursors["课程群一"], ts + 1)
        self.assertEqual(len(calls), 2)
        self.assertTrue(all(c["chatLabel"] == "课程群一" for c in a))
        self.assertTrue(all(len(c["candidateKey"]) == 43 for c in a))
        self.assertTrue(all("sender" not in c and "rawMessage" not in c for c in a))

    def test_sent_time_is_beijing_and_sorted_by_original_unix_timestamp(self):
        ts = int(datetime(2026, 11, 4, 4, 0, 0, tzinfo=timezone.utc).timestamp())

        def reader(name, cutoff):
            # Deliberately return rows out of order; output must use the source
            # Unix timestamp rather than the formatted display string.
            yield ("shard", 12, ts + 1, "11月6日提交模拟电路实验报告")
            yield ("shard", 11, ts, "11月6日提交电路实验报告")

        records, _, _ = bridge.extract_groups(
            {"chats": ["课程群"]}, b"beijing-time-test-key", {},
            reader=reader, now_ts=ts + 10
        )
        self.assertEqual([row["sentAt"] for row in records], [
            "2026-11-04 12:00:00",
            "2026-11-04 12:00:01",
        ])
        self.assertEqual([row["sentAtTs"] for row in records], [ts, ts + 1])
        self.assertEqual(len({row["messageKey"] for row in records}), 2)


    def test_repeated_notices_merge_but_different_deadlines_stay_separate(self):
        ts = int(datetime(2026, 11, 4, 4, 0, 0, tzinfo=timezone.utc).timestamp())
        rows = [
            ("shard", 21, ts, "请于11月6日前提交电路实验报告"),
            ("shard", 22, ts + 300, "提醒：11月6日前提交电路实验报告"),
            ("shard", 23, ts + 600, "请于11月7日前提交电路实验报告"),
        ]

        def reader(name, cutoff):
            yield from rows

        records, _, _ = bridge.extract_groups(
            {"chats": ["课程群"]}, b"notice-dedup-test-key", {},
            reader=reader, now_ts=ts + 900
        )
        self.assertEqual(len(records), 2)
        merged = next(row for row in records if row["deadline"].get("date") == "2026-11-06")
        distinct = next(row for row in records if row["deadline"].get("date") == "2026-11-07")
        self.assertEqual(len(merged["sourceMessages"]), 2)
        self.assertEqual(len(distinct["sourceMessages"]), 1)
        self.assertNotEqual(merged["noticeKey"], distinct["noticeKey"])
        self.assertEqual(merged["taskKey"], distinct["taskKey"])
        self.assertEqual(merged["taskSubject"], "电路实验报告")

    def test_sender_and_file_link_events_are_associated_with_candidate(self):
        ts = 1793764800
        sender = "wxid_teacher_01"
        rows = [
            {"shard": "db/Msg_a", "localId": 1, "sentTs": ts, "kind": "text",
             "text": "周五前提交电气实验报告", "senderName": "张老师", "senderIdentity": sender},
            {"shard": "db/Msg_a", "localId": 2, "sentTs": ts + 35, "kind": "file",
             "senderName": "张老师", "senderIdentity": sender,
             "attachment": {"kind": "file", "name": "实验报告模板.docx", "extension": "docx",
                            "sizeBytes": 2048, "localAvailable": True}},
            {"shard": "db/Msg_a", "localId": 3, "sentTs": ts + 50, "kind": "link",
             "senderName": "张老师", "senderIdentity": sender,
             "linkCard": {"kind": "link", "title": "报告提交入口",
                          "description": "在线提交", "url": "https://school.example/submit"}},
            {"shard": "db/Msg_a", "localId": 4, "sentTs": ts + 55, "kind": "file",
             "senderName": "李同学", "senderIdentity": "wxid_student_02",
             "attachment": {"kind": "file", "name": "无关文件.pdf", "extension": "pdf",
                            "sizeBytes": 512, "localAvailable": True}},
        ]

        def reader(name, cutoff):
            yield from rows

        records, _, _ = bridge.extract_groups(
            {"chats": ["电气专业学习群"]}, b"sender-attachment-test", {},
            reader=reader, now_ts=ts + 90
        )
        self.assertEqual(len(records), 1)
        record = records[0]
        self.assertEqual(record["senderName"], "张老师")
        self.assertEqual(record["attachments"][0]["name"], "实验报告模板.docx")
        self.assertEqual(record["linkCards"][0]["title"], "报告提交入口")
        self.assertIn("https://school.example/submit", record["links"])
        self.assertNotIn("无关文件.pdf", str(record["attachments"]))

    def test_custom_association_window_is_applied_to_files_and_link_cards(self):
        ts = 1793764800
        sender = "wxid_teacher_custom_window"
        rows = [
            {"shard": "db/Msg_custom", "localId": 1, "sentTs": ts, "kind": "text",
             "text": "周五前提交电气实验报告", "senderName": "张老师",
             "senderIdentity": sender},
            {"shard": "db/Msg_custom", "localId": 2, "sentTs": ts + 240, "kind": "file",
             "senderName": "张老师", "senderIdentity": sender,
             "attachment": {"kind": "file", "name": "延迟关联模板.docx",
                            "extension": "docx", "sizeBytes": 2048,
                            "localAvailable": True}},
            {"shard": "db/Msg_custom", "localId": 3, "sentTs": ts + 270, "kind": "link",
             "senderName": "张老师", "senderIdentity": sender,
             "linkCard": {"kind": "link", "title": "延迟关联提交入口",
                          "description": "在线提交",
                          "url": "https://school.example/custom-window"}},
        ]

        def reader(name, cutoff):
            yield from rows

        records, _, _ = bridge.extract_groups(
            {"chats": ["电气专业学习群"], "rules": {"associationSeconds": 300}},
            b"custom-association-window-test", {},
            reader=reader, now_ts=ts + 300
        )
        self.assertEqual(len(records), 1)
        self.assertEqual([item["name"] for item in records[0]["attachments"]],
                         ["延迟关联模板.docx"])
        self.assertEqual([item["title"] for item in records[0]["linkCards"]],
                         ["延迟关联提交入口"])
        self.assertIn("https://school.example/custom-window", records[0]["links"])

    def test_followup_text_is_merged_but_different_sender_is_not(self):
        ts = 1793764800
        rows = [
            {"shard": "db/Msg_a", "localId": 1, "sentTs": ts, "kind": "text",
             "text": "周五前提交电气实验报告", "senderName": "张老师", "senderIdentity": "teacher"},
            {"shard": "db/Msg_a", "localId": 2, "sentTs": ts + 40, "kind": "text",
             "text": "补充：实验报告使用指定模板提交", "senderName": "张老师", "senderIdentity": "teacher"},
            {"shard": "db/Msg_a", "localId": 3, "sentTs": ts + 50, "kind": "text",
             "text": "周五前提交英语作业", "senderName": "李同学", "senderIdentity": "student"},
        ]

        def reader(name, cutoff):
            yield from rows

        records, _, _ = bridge.extract_groups(
            {"chats": ["课程群"]}, b"followup-test", {}, reader=reader, now_ts=ts + 90
        )
        self.assertEqual(len(records), 2)
        teacher = next(item for item in records if item["senderName"] == "张老师")
        self.assertEqual(len(teacher["sourceMessages"]), 2)
        self.assertIn("补充", teacher["sourceMessage"])


    def test_repeated_notices_merge_by_normalized_topic_and_deadline(self):
        ts = 1793764800
        rows = [
            ("db/Msg_a", 101, ts, "2026-11-06前提交电气实验报告"),
            ("db/Msg_a", 205, ts + 86400, "2026-11-06前提交电气实验报告"),
            ("db/Msg_a", 306, ts + 172800, "取消：2026-11-06前提交电气实验报告"),
        ]

        def reader(name, cutoff):
            yield from rows

        records, _, _ = bridge.extract_groups(
            {"chats": ["电气专业学习群"]}, b"notice-merge-test", {},
            reader=reader, now_ts=ts + 90000
        )
        self.assertEqual(len(records), 1, [(r["title"], r.get("taskKey"), r.get("noticeKey"), r["deadline"]) for r in records])
        self.assertEqual(len(records[0]["sourceMessages"]), 2)
        self.assertEqual(len(records[0]["sourceMessageKeys"]), 3)
        self.assertTrue(records[0]["noticeKey"])
        self.assertEqual(records[0]["action"], "cancel")
        self.assertIn("电气实验报告", records[0]["sourceMessage"])

    def test_watermark_overlap(self):
        ts = 1793764800
        def reader(name, cutoff):
            self.assertEqual(cutoff, ts - bridge.OVERLAP_SECONDS)
            return iter([])
        _, states, _ = bridge.extract_groups(
            {"chats": ["选中群"]}, b"key", {"选中群": ts},
            reader=reader, now_ts=ts + 3600)
        self.assertEqual(states["选中群"], ts)

    def test_setup_validation(self):
        self.assertEqual(bridge.DEFAULT_SITE, "https://dorm.0701000.xyz")
        self.assertEqual(bridge.validate_site("https://dorm.0701000.xyz/"),
                         "https://dorm.0701000.xyz")
        self.assertEqual(bridge.validate_site("https://DORM.0701000.XYZ"),
                         "https://dorm.0701000.xyz")
        self.assertEqual(bridge.validate_site("https://dorm-os-dk9.pages.dev/"),
                         "https://dorm-os-dk9.pages.dev")
        for bad in (
            "http://not-secure", "https://example.com", "https://user:pw@example.com",
            "https://example.com/path", "https://example.com/?key=123",
            "https://dorm.0701000.xyz.evil.example", "https://www.dorm.0701000.xyz",
            "https://dorm.0701000.xyz:444", "https://dorm.0701000.xyz/path",
        ):
            with self.assertRaises(bridge.BridgeError):
                bridge.validate_site(bad)

    def test_empty_candidate_batch_advances_cursor_without_ticktick_connection(self):
        with TemporaryDirectory() as temp:
            state_path = Path(temp) / "empty-state.json"
            next_state = {"课程群": 1793764800}
            with patch.object(bridge, "STATE", state_path), \
                 patch.object(bridge, "ticktick_token",
                              side_effect=AssertionError("empty batch must not read a TickTick token")):
                result = bridge.sync_to_ticktick({"chats": ["课程群"]}, [], next_state)
            self.assertEqual(result, {
                "created": 0, "updated": 0, "duplicates": 0, "total": 0
            })
            self.assertEqual(json.loads(state_path.read_text(encoding="utf-8")), next_state)

    def test_checkpoint_only_after_success(self):
        with TemporaryDirectory() as temp:
            old_state = bridge.STATE
            bridge.STATE = Path(temp) / "checkpoints.json"
            cfg = {"chats": ["课程群"], "site": "https://dorm-os-dk9.pages.dev",
                   "deviceId": "wxd_" + "a"*24,
                   "tokenDpapi": "ignored", "hmacDpapi": "ignored",
                   "ticktickTokenDpapi": "ignored"}
            row = {"candidateKey": "a"*43, "sentAt": "2026-11-04T04:00:00Z"}
            try:
                with patch("managed_sync.local_settings", return_value=None), \
                     patch.object(bridge, "load_config", return_value=cfg), \
                     patch.object(bridge, "opened", return_value=b"private-hmac"), \
                     patch.object(bridge, "ticktick_token", return_value="x" * 32), \
                     patch.object(bridge, "extract_groups",
                         return_value=([row], {"课程群": 1000}, ["synthetic"])), \
                     patch.object(ticktick_mcp, "sync_records",
                         side_effect=ticktick_mcp.TickTickError("offline")):
                    with self.assertRaises(bridge.BridgeError):
                        bridge.main(["sync"])
                self.assertFalse(bridge.STATE.exists(),
                                 "network failure must not advance the local checkpoint")
                with patch("managed_sync.local_settings", return_value=None), \
                     patch.object(bridge, "load_config", return_value=cfg), \
                     patch.object(bridge, "opened", return_value=b"private-hmac"), \
                     patch.object(bridge, "ticktick_token", return_value="x" * 32), \
                     patch.object(bridge, "extract_groups",
                         return_value=([row], {"课程群": 1000}, ["synthetic"])), \
                     patch.object(ticktick_mcp, "sync_records",
                         return_value={"created": 1, "duplicates": 0, "total": 1}):
                    bridge.main(["sync"])
                self.assertEqual(json.loads(bridge.STATE.read_text()), {"课程群": 1000})
            finally:
                bridge.STATE = old_state



    def test_preview_marks_create_as_pending_remote_dedup(self):
        lines = bridge.preview_lines([{
            "title": "打印四六级准考证",
            "action": "create",
            "deadline": {"precision": "unknown"},
        }])
        self.assertIn("[待远端查重]", lines[0])
        self.assertNotIn("[新任务]", lines[0])

    def test_audit_command_does_not_sync_or_advance_cursor(self):
        cfg = {
            "chats": ["课程群"], "site": "https://dorm-os-dk9.pages.dev",
            "deviceId": "wxd_" + "a" * 24, "tokenDpapi": "ignored",
            "hmacDpapi": "ignored", "ticktickTokenDpapi": "ignored",
        }
        row = {"candidateKey": "a" * 43, "messageKey": "m" * 43,
               "title": "提交实验报告", "sentAt": "2026-11-04 12:00:00"}
        with (
            patch("managed_sync.local_settings", return_value=None),
            patch.object(bridge, "load_config", return_value=cfg),
            patch.object(bridge, "opened", return_value=b"private-hmac"),
            patch.object(bridge, "read_state", return_value={}),
            patch.object(bridge, "extract_groups", return_value=([row], {"课程群": 1000}, [])),
            patch.object(bridge, "audit_to_ticktick") as audit,
            patch.object(bridge, "sync_to_ticktick") as sync,
            patch.object(bridge, "save_json") as save,
        ):
            self.assertEqual(bridge.main(["audit"]), 0)
        audit.assert_called_once_with(cfg, [row])
        sync.assert_not_called()
        save.assert_not_called()

    def test_sensitive_link_params_rejected(self):
        # Credential-style query/fragment parameters never reach the cloud.
        self.assertEqual(
            bridge.extract_https_links("填表 https://school.example/form?token=abc 提交"), [])
        self.assertEqual(
            bridge.extract_https_links(
                "看 https://school.example/a?id=1&api_key=x "
                "和 https://school.example/b#access_token=xyz 提交"), [])
        self.assertEqual(
            bridge.extract_https_links(
                "看 https://school.example/a?id=1&next=2 提交"),
            ["https://school.example/a?id=1&next=2"])
        # Word-boundary matching: classcode is a plain value, invite_code is
        # conservatively treated as sensitive.
        self.assertEqual(
            bridge.extract_https_links("提交 https://school.example/d?classcode=7 提交"),
            ["https://school.example/d?classcode=7"])
        self.assertEqual(
            bridge.extract_https_links("提交 https://school.example/d?invite_code=7 提交"), [])
        # Malformed percent-encoding is treated as unvalidatable.
        self.assertEqual(
            bridge.extract_https_links("提交 https://school.example/e?na%2me=1 提交"), [])
        self.assertEqual(
            bridge.extract_https_links("提交 https://school.example/e?na%2me=%zz 提交"), [])
        # camelCase composites hit the substring tier (regression for V1.1
        # review: authToken / clientSecret slipped past boundary matching).
        self.assertEqual(
            bridge.extract_https_links("提交 https://school.example/f?authToken=x 提交"), [])
        self.assertEqual(
            bridge.extract_https_links("提交 https://school.example/f?clientSecret=y 提交"), [])
        self.assertEqual(
            bridge.extract_https_links("提交 https://school.example/f?secretKey=z 提交"), [])
        # Percent-encoded bytes that are not valid UTF-8 must be rejected the
        # same way JavaScript decodeURIComponent throws (V1.1 review P0):
        # unquote(errors="replace") used to silently accept ?%FF=1.
        self.assertEqual(
            bridge.extract_https_links("提交 https://school.example/g?%FFx=1 提交"), [])
        self.assertEqual(
            bridge.extract_https_links("提交 https://school.example/g?%C3%A9d=1 提交"),
            ["https://school.example/g?%C3%A9d=1"])

    def test_link_port_validation_matches_js(self):
        # WHATWG new URL() rejects non-numeric and out-of-range ports; the
        # collector must agree so one bad link cannot sink a whole batch.
        self.assertEqual(
            bridge.extract_https_links("看 https://school.example:abc/report 提交"), [])
        self.assertEqual(
            bridge.extract_https_links("看 https://school.example:99999/x 提交"), [])
        self.assertEqual(
            bridge.extract_https_links("看 https://school.example:8443/x 提交"),
            ["https://school.example:8443/x"])



    def test_scope_filter_only_excludes_explicit_target_conflicts(self):
        scope = {"school": "", "campus": "江淮校区", "grade": "2026级，大一", "major": "电气工程及其自动化", "class": "", "ownRoles": [], "excludePhrases": []}
        self.assertEqual(bridge.evaluate_scope("仅限龙子湖校区学生提交实验报告", scope)[0], "out_of_scope")
        self.assertEqual(bridge.evaluate_scope("面向江淮校区同学提交实验报告", scope)[0], "matched")
        self.assertEqual(bridge.evaluate_scope("龙子湖校区图书馆的实验报告说明", scope)[0], "unscoped")
        self.assertEqual(bridge.evaluate_scope("仅限2025级同学报名", scope)[0], "out_of_scope")
        self.assertEqual(bridge.evaluate_scope("2025级和2026级同学均可报名", scope)[0], "matched")
        self.assertEqual(bridge.evaluate_scope("非本专业学生无需报名", {**scope, "excludePhrases": ["非本专业"]})[0], "out_of_scope")

    def test_role_priority_prefers_own_duty_then_teacher_then_class_roles(self):
        scope = {"ownRoles": ["学习委员"]}
        self.assertEqual(bridge._candidate_priority("teacher", "学习委员负责收集实验报告", scope)[0], 5)
        self.assertEqual(bridge._candidate_priority("teacher", "提交高数作业", {})[0], 3)
        self.assertEqual(bridge._candidate_priority("class_rep", "提交高数作业", {})[0], 1)
        self.assertEqual(bridge._candidate_priority("student", "提交高数作业", {})[0], 0)

    def test_extract_groups_filters_explicitly_out_of_scope_and_keeps_unknown(self):
        ts = 1793764800
        rows = [("db/Msg_a", 1, ts, "仅限龙子湖校区学生提交实验报告"), ("db/Msg_a", 2, ts + 10, "龙子湖校区图书馆的实验报告说明")]
        def reader(name, cutoff):
            yield from rows
        records, _, summary = bridge.extract_groups(
            {"chats": ["课程群"], "scope": {"school": "", "campus": "江淮校区", "grade": "", "major": "", "class": "", "ownRoles": [], "excludePhrases": []}},
            b"scope-filter-test", {}, reader=reader, now_ts=ts + 100)
        self.assertEqual(len(records), 1)
        self.assertIn("范围排除 1", summary[0])
        self.assertEqual(records[0]["scopeStatus"], "unscoped")

    def test_candidate_priority_is_attached_to_records(self):
        ts = 1793764800
        secret = b"record-priority-test"
        chat = "课程群"
        group_key = bridge.fingerprint(secret, "chat", chat)
        rows = [{"shard": "db/Msg_a", "localId": 1, "sentTs": ts, "kind": "text", "text": "学习委员负责收集电气实验报告，请于11月6日前提交", "senderName": "张老师", "senderIdentity": "teacher"}]
        def reader(name, cutoff):
            yield from rows
        records, _, _ = bridge.extract_groups(
            {"chats": [chat], "scope": {"school": "", "campus": "", "grade": "", "major": "", "class": "", "ownRoles": ["学习委员"], "excludePhrases": []},
             "senderRoles": [{"groupKey": group_key, "senderName": "张老师", "role": "teacher"}]},
            secret, {}, reader=reader, now_ts=ts + 100)
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["senderRole"], "teacher")
        self.assertEqual(records[0]["priority"], 5)
        self.assertIn("本人职务匹配", records[0]["priorityReason"])


    def test_reference_reply_cancellation_and_reminder_reach_rules(self):
        ts = 1793764800
        cases = (
            {
                "text": "活动取消",
                "quotedText": "原定2026年12月5日参加学院活动",
                "expected_action": "cancel",
                "expected_kind": "activity",
            },
            {
                "text": "提醒一下，别忘了",
                "quotedText": "原定2026年12月7日前提交电气实验报告",
                "expected_action": "create",
                "expected_kind": "homework",
            },
        )
        for index, case in enumerate(cases, 1):
            with self.subTest(text=case["text"]):
                def reader(chat, cutoff):
                    yield {
                        "shard": "db/Msg_reference",
                        "localId": index,
                        "sentTs": ts,
                        "kind": "text",
                        "text": case["text"],
                        "quotedText": case["quotedText"],
                        "senderName": "张老师",
                        "senderIdentity": "teacher",
                    }

                records, _, _ = bridge.extract_groups(
                    {"chats": ["课程群"]},
                    b"reference-reply-rules-test",
                    {},
                    reader=reader,
                    now_ts=ts + 100,
                )
                self.assertEqual(len(records), 1)
                self.assertEqual(records[0]["action"], case["expected_action"])
                self.assertEqual(records[0]["kind"], case["expected_kind"])
                if case["text"].startswith("提醒"):
                    self.assertEqual(records[0]["deadline"], {"precision": "date", "date": "2026-12-07"})
                self.assertIn("电气实验报告" if case["expected_kind"] == "homework" else "学院活动",
                              records[0]["taskSubject"])

    def test_reference_reply_uses_current_intent_and_original_task_identity(self):
        ts = 1793764800
        original_text = "请于明天前提交电气实验报告"

        def collect(reply=None, quoted_ts=None):
            row = {
                "shard": "db/Msg_reference", "localId": 1, "sentTs": ts,
                "kind": "text", "text": original_text if reply is None else reply,
                "senderName": "张老师", "senderIdentity": "teacher",
            }
            if reply is not None:
                row.update(quotedText=original_text, quotedSentTs=quoted_ts, sentTs=ts + 86400)
            return bridge.extract_groups({"chats": ["课程群"]}, b"reference-identity", {},
                                         reader=lambda *_: [row], now_ts=ts + 86500)[0]

        original, = collect()
        for reply in ("收到", "我已经交了", "谢谢", "怎么交作业", "我晚点交可以吗？"):
            with self.subTest(reply=reply):
                self.assertEqual(collect(reply), [])
        cancelled, = collect("不用交了")
        self.assertEqual(cancelled["action"], "cancel")
        self.assertEqual(cancelled["taskKey"], original["taskKey"])
        changed, = collect("延期到2026年12月4日")
        self.assertEqual(changed["taskKey"], original["taskKey"])
        self.assertEqual(changed["deadline"], {"precision": "date", "date": "2026-12-04"})
        reminded, = collect("提醒一下，别忘了", ts)
        self.assertEqual(reminded["deadline"], original["deadline"])
        self.assertEqual(reminded["taskKey"], original["taskKey"])
        self.assertTrue(reminded["quotedFollowup"])
        unanchored, = collect("提醒一下，别忘了")
        self.assertEqual(unanchored["deadline"], {"precision": "unknown"})

        task_word_reminder, = collect("提醒一下，别忘了提交", ts)
        self.assertEqual(task_word_reminder["taskKey"], original["taskKey"])
        self.assertEqual(task_word_reminder["taskSubject"], original["taskSubject"])
        self.assertTrue(task_word_reminder["quotedFollowup"])

        supplemented, = collect("补充：请使用新模板 https://school.example/template", ts)
        self.assertEqual(supplemented["taskKey"], original["taskKey"])
        self.assertTrue(supplemented["quotedFollowup"])
        self.assertIn("https://school.example/template", supplemented["links"])

    def test_one_group_failure_does_not_block_other_groups_or_advance_failed_cursor(self):
        ts = 1793764800

        def reader(chat, cutoff):
            if chat == "暂时不可读的群":
                raise bridge.BridgeError("synthetic group failure")
            yield ("shard/Msg", 7, ts, "11月6日前提交电气实验报告")

        records, next_state, notes = bridge.extract_groups(
            {"chats": ["暂时不可读的群", "正常课程群"]},
            b"group-isolation-test-key",
            {"暂时不可读的群": ts - 100, "正常课程群": 0},
            reader=reader,
            now_ts=ts + 10,
        )

        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["chatLabel"], "正常课程群")
        self.assertEqual(next_state["暂时不可读的群"], ts - 100)
        self.assertEqual(next_state["正常课程群"], ts)
        self.assertTrue(any("群读取失败：暂时不可读的群" in note for note in notes))

    def test_merge_duplicate_notices_deduplicates_resources_by_stable_identity(self):
        first = {
            "noticeKey": "same-notice",
            "candidateKey": "candidate-a",
            "sentAtTs": 100,
            "sourceMessages": ["原始通知"],
            "links": ["https://school.example/form"],
            "linkCards": [
                {"kind": "link", "title": "报名入口", "url": "https://school.example/form"}
            ],
            "attachments": [
                {"name": "通知.pdf", "extension": "pdf", "sizeBytes": 100}
            ],
        }
        second = {
            "noticeKey": "same-notice",
            "candidateKey": "candidate-b",
            "sentAtTs": 110,
            "sourceMessages": ["原始通知", "补充通知"],
            "links": ["https://school.example/form", "https://school.example/rules"],
            "linkCards": [
                {"kind": "link", "title": "报名入口", "url": "https://school.example/form"},
                {"kind": "link", "title": "活动规则", "url": "https://school.example/rules"},
            ],
            "attachments": [
                {"name": "通知.pdf", "extension": "pdf", "sizeBytes": 100},
                {"name": "名单.xlsx", "extension": "xlsx", "sizeBytes": 200},
            ],
        }

        merged = bridge._merge_duplicate_notices([first, second])
        self.assertEqual(len(merged), 1)
        self.assertEqual(merged[0]["sourceMessages"], ["原始通知", "补充通知"])
        self.assertEqual(merged[0]["links"], [
            "https://school.example/form", "https://school.example/rules"
        ])
        self.assertEqual(len(merged[0]["linkCards"]), 2)
        self.assertEqual(len(merged[0]["attachments"]), 2)
        self.assertEqual(merged[0]["sourceMessage"], "原始通知；补充通知")




    def test_image_only_reference_reply_attaches_to_anchored_activity(self):
        ts = 1796332800
        chat = "2026110班"
        sender = "袁钰洁"
        rows = [
            {
                "shard": "db/Msg_activity", "localId": 10, "sentTs": ts - 60,
                "kind": "text", "text": "AI赋能·智启未来线上公益课活动通知，请完成课程学习",
                "senderName": sender, "senderIdentity": sender,
            },
            {
                "shard": "db/Msg_quote", "localId": 11, "sentTs": ts + 6 * 3600,
                "kind": "text", "text": "该活动最少需要四天 请同学们抓紧时间完成",
                "senderName": sender, "senderIdentity": sender,
                "quotedText": "[图片]", "quotedSentTs": ts - 30,
                "quotedSenderName": sender, "quotedType": 3,
                "quotedTitle": "AI赋能·智启未来活动海报",
            },
        ]
        records, _, _ = bridge.extract_groups(
            {"chats": [chat]}, b"image-reference-followup-test",
            {}, reader=lambda *_: rows, now_ts=ts + 7 * 3600,
        )
        self.assertEqual(len(records), 1)
        self.assertIn("ai赋能", records[0]["taskSubject"])
        self.assertIn("该活动最少需要四天", records[0]["sourceMessage"])
        self.assertEqual(records[0]["kind"], "activity")

    def test_unresolved_image_only_reference_does_not_create_standalone_task(self):
        ts = 1796332800
        row = {
            "shard": "db/Msg_quote", "localId": 12, "sentTs": ts + 6 * 3600,
            "kind": "text", "text": "该活动最少需要四天 请同学们抓紧时间完成",
            "senderName": "袁钰洁", "senderIdentity": "袁钰洁",
            "quotedText": "", "quotedSentTs": ts - 30,
            "quotedSenderName": "袁钰洁", "quotedType": 3,
            "quotedTitle": "活动海报",
        }
        records, _, _ = bridge.extract_groups(
            {"chats": ["2026110班"]}, b"image-reference-unresolved-test",
            {}, reader=lambda *_: [row], now_ts=ts + 7 * 3600,
        )
        self.assertEqual(records, [])

if __name__ == "__main__":
    main()