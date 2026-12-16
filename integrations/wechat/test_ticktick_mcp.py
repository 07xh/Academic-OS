import unittest
from unittest.mock import patch
import urllib.request

import ticktick_mcp


class FakeClient:
    def __init__(self, token):
        self.token = token
        self.calls = []
        self.projects = [{"id": "project-review", "name": ticktick_mcp.TARGET_PROJECT}]
        self.tags = [
            {"name": ticktick_mcp.RETIRED_REVIEW_TAG},
            {"name": ticktick_mcp.SOURCE_TAG},
        ]
        self.created_projects = []
        self.open_tasks = []
        self.completed_tasks = []
        self.details = {}
        self.created = []
        self.updated = []

    def connect(self):
        return self

    def call(self, name, args):
        self.calls.append((name, args))
        if name == "list_projects":
            return {"result": list(self.projects)}
        if name == "list_columns":
            return {"result": [
                {"id": "column-review", "name": "待确认"},
                {"id": "column-homework", "name": "作业学习"},
                {"id": "column-activity", "name": "活动通知"},
                {"id": "column-exam", "name": "考试安排"},
            ]}
        if name == "create_project":
            self.created_projects.append(args["name"])
            project = {"id": "project-created", "name": args["name"]}
            self.projects.append(project)
            return project
        if name == "list_tags":
            return {"result": list(self.tags)}
        if name == "create_tag":
            tag = args["tag"]
            self.tags.append({"name": tag["name"], "label": tag["label"]})
            return {"name": tag["name"]}
        if name == "filter_tasks":
            return {"result": list(self.open_tasks)}
        if name == "list_completed_tasks_by_date":
            return {"result": list(self.completed_tasks)}
        if name == "get_task_by_id":
            if "id" not in args or "task_id" in args:
                raise AssertionError("get_task_by_id must use the upstream id argument")
            return self.details.get(args["id"], {})
        if name == "create_task":
            self.created.append(args["task"])
            task_id = "task-" + str(len(self.created))
            self.open_tasks.append({**args["task"], "id": task_id, "status": 0})
            return {"id": task_id}
        if name == "update_task":
            if not args["task"].get("projectId"):
                raise ticktick_mcp.TickTickError("Task not found without projectId")
            self.updated.append(args)
            for row in self.open_tasks:
                if row.get("id") == args["task_id"]:
                    row.update(args["task"])
            return {"id": args["task_id"]}
        raise AssertionError("unexpected tool: " + name)


class TickTickMcpTests(unittest.TestCase):
    def test_empty_batch_returns_without_creating_or_connecting_client(self):
        def forbidden_factory(token):
            raise AssertionError("empty batch must not create or connect a TickTick client")

        result = ticktick_mcp.sync_records("x" * 32, [], client_factory=forbidden_factory)
        self.assertEqual(result, {
            "created": 0, "updated": 0, "duplicates": 0, "total": 0
        })

    def test_task_detail_uses_advertised_task_id_argument(self):
        class SchemaClient:
            tools = {"get_task_by_id": {"inputSchema": {
                "properties": {"task_id": {"type": "string"}},
                "required": ["task_id"],
            }}}

            def call(inner, name, arguments):
                self.assertEqual(name, "get_task_by_id")
                self.assertEqual(arguments, {"task_id": "synthetic-task"})
                return {"result": {"id": "synthetic-task", "content": "synthetic"}}

        self.assertEqual(ticktick_mcp._task_detail(SchemaClient(), {"id": "synthetic-task"})["id"],
                         "synthetic-task")

    def setUp(self):
        self.clients = []

        def factory(token):
            client = FakeClient(token)
            self.clients.append(client)
            return client

        self.factory = factory
        self.record = {
            "messageKey": "stable-message-hash",
            "title": "提交高数作业",
            "taskSubject": "高数作业",
            "kind": "homework",
            "chatLabel": "高数课程群",
            "sentAt": "2026-11-30 18:00:00",
            "sourceMessage": "周五前提交高数作业",
            "senderName": "张老师",
            "deadline": {"precision": "date", "date": "2026-12-04"},
            "links": ["https://school.example/report",
                      "https://school.example/form?access_token=secret"],
        }

    def test_redirect_handler_never_forwards_pat(self):
        from urllib.request import Request
        handler = ticktick_mcp.NoRedirect()
        request = Request(
            ticktick_mcp.ENDPOINT, headers={"Authorization": "Bearer secret"}
        )
        self.assertIsNone(handler.redirect_request(
            request, None, 302, "Found", {}, "https://attacker.invalid/collect"
        ))

    def test_ticktick_proxy_handler_bypasses_only_its_own_host(self):
        from urllib.request import Request

        proxy = "http://proxy.example:7890"
        handler = ticktick_mcp.TickTickProxyHandler({"https": proxy})
        with patch.object(
            urllib.request.ProxyHandler, "proxy_open", return_value="proxied"
        ) as parent_proxy_open:
            ticktick_request = Request(ticktick_mcp.ENDPOINT)
            self.assertIsNone(handler.https_open(ticktick_request))
            parent_proxy_open.assert_not_called()

            other_request = Request("https://example.com/")
            self.assertEqual(
                handler.https_open(other_request), "proxied"
            )
            parent_proxy_open.assert_called_once()

        client = ticktick_mcp.Client("x" * 32)
        self.assertTrue(any(
            isinstance(item, ticktick_mcp.TickTickProxyHandler)
            for item in client.opener.handlers
        ))

    def test_task_subject_normalization_handles_relative_date_suffixes(self):
        expected = ticktick_mcp._normalise_task_subject("提交电工实验报告")
        self.assertEqual(ticktick_mcp._normalise_task_subject("3天后前提交电工实验报告"), expected)
        self.assertEqual(ticktick_mcp._normalise_task_subject("3天后之前提交电工实验报告"), expected)

    def test_safe_links_reject_credentials_and_secret_parameters(self):
        self.assertEqual(ticktick_mcp._safe_links([
            "https://school.example/report",
            "https://school.example/form?access_token=secret",
            "https://user:pw@school.example/private",
            "http://school.example/insecure",
        ]), ["https://school.example/report"])

    def test_safe_links_reject_ticket_and_malformed_encoded_parameter_names(self):
        self.assertEqual(ticktick_mcp._safe_links([
            "https://school.example/report?classcode=7",
            "https://school.example/form?ticket=private",
            "https://school.example/form?accessKey=private",
            "https://school.example/form?auth_key=private",
            "https://school.example/form?invite_code=private",
            "https://school.example/form?%FFx=1",
        ]), ["https://school.example/report?classcode=7"])

    def test_owned_reschedule_updates_same_day_time_and_all_day_mode(self):
        cases = [
            (
                {"precision": "date", "date": "2026-12-04", "time": "18:00"},
                "2026-12-04T16:00:00+08:00", False,
                "2026-12-04T18:00:00+08:00", False,
            ),
            (
                {"precision": "date", "date": "2026-12-04"},
                "2026-12-04T18:00:00+08:00", False,
                "2026-12-04T23:59:00+08:00", True,
            ),
        ]
        for deadline, old_due, old_all_day, expected_due, expected_all_day in cases:
            with self.subTest(deadline=deadline):
                record = {
                    **self.record,
                    "action": "reschedule",
                    "deadline": deadline,
                    "sourceMessages": ["延期通知：高数作业"],
                    "sourceMessage": "延期通知：高数作业",
                    "sentAt": "2026-11-30 18:00:00",
                    "links": [],
                    "attachments": [],
                }
                body = (
                    "变更记录（延期/改期）：2026-11-30 18:00:00\n"
                    "延期通知：高数作业"
                )
                existing = {
                    "id": "task-1",
                    "projectId": "project-review",
                    "columnId": "column-homework",
                    "status": 0,
                    "title": "提交高数作业",
                    "content": body,
                    "dueDate": old_due,
                    "isAllDay": old_all_day,
                    "tags": [ticktick_mcp.SOURCE_TAG, ticktick_mcp.CHANGE_TAG],
                    "_xiaoxuSourceOwned": True,
                }
                client = FakeClient("x" * 32)
                self.assertTrue(ticktick_mcp._append_missing_resources(
                    client, existing, record, "project-review", "column-homework"
                ))
                update = client.updated[0]["task"]
                self.assertEqual(update["dueDate"], expected_due)
                self.assertEqual(update["isAllDay"], expected_all_day)
                self.assertFalse(ticktick_mcp._append_missing_resources(
                    client, existing, record, "project-review", "column-homework"
                ))

    def test_creates_task_in_canonical_wechat_reading_project(self):
        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=self.factory)
        self.assertEqual(result, {"created": 1, "updated": 0, "duplicates": 0, "total": 1})
        task = self.clients[0].created[0]
        self.assertEqual(task["title"], "提交高数作业")
        self.assertEqual(task["projectId"], "project-review")
        self.assertEqual(task["tags"], [ticktick_mcp.SOURCE_TAG])
        self.assertEqual(task["columnId"], "column-homework")
        self.assertEqual(task["priority"], 0)
        self.assertIn("来源：高数课程群 · 张老师 · 2026-11-30 18:00:00", task["content"])
        self.assertIn("内容：周五前提交高数作业", task["content"])
        self.assertIn("[打开链接](https://school.example/report)", task["content"])
        self.assertNotIn("access_token=secret", task["content"])
        self.assertNotIn("【校序微信消息ID:", task["content"])
        self.assertNotIn("【校序微信任务键:", task["content"])
        self.assertEqual(task["dueDate"], "2026-12-04T23:59:00+08:00")
        self.assertNotIn("状态：待人工确认", task["content"])
        names = [name for name, _ in self.clients[0].calls]
        self.assertIn("list_projects", names)
        self.assertIn("filter_tasks", names)
        filter_args = next(args for name, args in self.clients[0].calls if name == "filter_tasks")
        self.assertEqual(filter_args["filter"]["status"], [0, -1])
        self.assertEqual(filter_args["filter"]["projectIds"], ["project-review"])
        self.assertIn("list_completed_tasks_by_date", names)
        self.assertIn("create_task", names)
        self.assertNotIn("search", names)

    def test_cancel_notice_is_marked_for_review_and_never_gets_a_due_date(self):
        record = {
            **self.record,
            "action": "cancel",
            "title": "无需提交高数作业",
        }
        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=self.factory)
        self.assertEqual(result["created"], 1)
        task = self.clients[0].created[0]
        self.assertTrue(task["title"].startswith("【取消通知待审核】"))
        self.assertIn("事件：取消通知（待人工核对）", task["content"])
        self.assertIn("原任务不会被自动删除或标记完成。", task["content"])
        self.assertNotIn("dueDate", task)
        self.assertEqual(task["columnId"], "column-homework")
        self.assertNotIn(ticktick_mcp.RETIRED_REVIEW_TAG, task["tags"])

    def test_ambiguous_deadline_is_visible_but_never_written_as_due_date(self):
        record = {
            **self.record,
            "taskKey": "t" * 43,
            "chatKey": "c" * 43,
            "taskSubject": "高数作业",
            "deadline": {"precision": "ambiguous", "expression": "下周"},
        }
        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=self.factory)
        self.assertEqual(result["created"], 1)
        task = self.clients[0].created[0]
        self.assertIn("日期待确认：下周", task["content"])
        self.assertNotIn("dueDate", task)
        self.assertEqual(task["columnId"], "column-review")
        self.assertNotIn(ticktick_mcp.RETIRED_REVIEW_TAG, task["tags"])
        self.assertNotIn("【校序微信", task["content"])

    def test_creates_permanent_source_tag_when_missing(self):
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.tags = [{"name": ticktick_mcp.RETIRED_REVIEW_TAG}]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(result["created"], 1)
        created = [args["tag"]["name"] for name, args in clients[0].calls if name == "create_tag"]
        self.assertIn(ticktick_mcp.SOURCE_TAG, created)
        self.assertIn(ticktick_mcp.CHANGE_TAG, created)
        self.assertEqual(clients[0].created[0]["tags"], [ticktick_mcp.SOURCE_TAG])
        self.assertNotIn(
            ticktick_mcp.RETIRED_REVIEW_TAG,
            [args["tag"]["name"] for name, args in clients[0].calls if name == "create_tag"],
        )

    def test_existing_active_task_loses_retired_review_tag_without_duplicate_creation(self):
        marker = ticktick_mcp._marker(self.record["messageKey"])
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "existing-task", "projectId": "project-review", "status": 0,
                "title": self.record["title"], "columnId": "column-homework",
                "tags": [ticktick_mcp.SOURCE_TAG, ticktick_mcp.RETIRED_REVIEW_TAG, "手动标签"],
                "content": "来源：高数课程群\\n内容：周五前提交高数作业\\n" + marker,
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 1)
        self.assertEqual(len(clients[0].created), 0)
        update = next(args["task"] for name, args in clients[0].calls if name == "update_task")
        self.assertEqual(update["tags"], ["手动标签", ticktick_mcp.SOURCE_TAG])
        self.assertNotIn("columnId", update)

    def test_missing_canonical_project_fails_closed_without_creating_a_replacement(self):
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            client.projects = []
            client_holder.append(client)
            return client

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "未找到唯一"):
            ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(client_holder[0].created_projects, [])
        self.assertEqual(client_holder[0].created, [])


    def test_duplicate_canonical_projects_fail_closed_without_writing(self):
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            client.projects = [
                {"id": "project-a", "name": ticktick_mcp.TARGET_PROJECT},
                {"id": "project-b", "name": ticktick_mcp.TARGET_PROJECT},
            ]
            client_holder.append(client)
            return client

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "未找到唯一"):
            ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(client_holder[0].created_projects, [])
        self.assertEqual(client_holder[0].created, [])

    def test_missing_target_column_fails_closed_without_writing(self):
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            original_call = client.call

            def call(name, arguments):
                if name == "list_columns":
                    return {"result": [
                        {"id": "column-review", "name": "待确认"},
                        {"id": "column-homework", "name": "作业学习"},
                        {"id": "column-activity", "name": "活动通知"},
                    ]}
                return original_call(name, arguments)

            client.call = call
            client_holder.append(client)
            return client

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "缺少必要分类"):
            ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(client_holder[0].created, [])
        self.assertFalse(any(name == "create_task" for name, _ in client_holder[0].calls))

    def test_duplicate_target_columns_fail_closed_before_writing(self):
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            original_call = client.call

            def call(name, arguments):
                if name == "list_columns":
                    return {"result": [
                        {"id": "column-review-a", "name": "待确认"},
                        {"id": "column-review-b", "name": "待确认"},
                        {"id": "column-homework", "name": "作业学习"},
                        {"id": "column-activity", "name": "活动通知"},
                        {"id": "column-exam", "name": "考试安排"},
                    ]}
                return original_call(name, arguments)

            client.call = call
            client_holder.append(client)
            return client

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "多个同名分类"):
            ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(client_holder[0].created, [])
        self.assertFalse(any(name == "create_task" for name, _ in client_holder[0].calls))

    def test_target_column_without_id_fails_closed_before_writing(self):
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            original_call = client.call

            def call(name, arguments):
                if name == "list_columns":
                    return {"result": [
                        {"id": "column-review", "name": "待确认"},
                        {"name": "作业学习"},
                        {"id": "column-activity", "name": "活动通知"},
                        {"id": "column-exam", "name": "考试安排"},
                    ]}
                return original_call(name, arguments)

            client.call = call
            client_holder.append(client)
            return client

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "缺少有效 ID"):
            ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(client_holder[0].created, [])
        self.assertFalse(any(name == "create_task" for name, _ in client_holder[0].calls))

    def test_duplicate_in_active_completed_or_abandoned_task_is_not_created(self):
        marker = ticktick_mcp._marker(self.record["messageKey"])
        cases = (("open_tasks", 0), ("completed_tasks", 2), ("open_tasks", -1))
        for bucket, status in cases:
            with self.subTest(bucket=bucket, status=status):
                client_holder = []

                def factory(token):
                    client = FakeClient(token)
                    setattr(client, bucket, [{"id": "existing", "status": status, "content": "原消息 " + marker}])
                    client_holder.append(client)
                    return client

                result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
                self.assertEqual(result["created"], 0)
                self.assertEqual(result["duplicates"], 1)
                self.assertEqual(client_holder[0].created, [])

    def test_same_title_without_source_marker_is_not_suppressed(self):
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "other", "title": self.record["title"], "content": "different assignment"
            }]
            client_holder.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(result["created"], 1)
        self.assertEqual(result["duplicates"], 0)
        self.assertEqual(client_holder[0].created[0]["projectId"], "project-review")

    def test_missing_list_content_expands_exact_title_by_task_id(self):
        marker = ticktick_mcp._marker(self.record["messageKey"])
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{"id": "existing", "title": self.record["title"]}]
            client.details["existing"] = {"id": "existing", "content": "metadata " + marker}
            client_holder.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["created"], 0)
        self.assertIn(("get_task_by_id", {"id": "existing"}), client_holder[0].calls)


    def test_markdown_task_content_is_compact_and_omits_empty_sections(self):
        record = {
            **self.record,
            "senderName": "张老师",
            "sourceMessages": ["周五前提交高数作业", "模板见附件，请按模板填写"],
            "linkCards": [{
                "kind": "link", "title": "作业提交入口",
                "description": "在线提交", "url": "https://school.example/submit"
            }],
            "attachments": [{
                "kind": "file", "name": "高数作业模板.docx",
                "extension": "docx", "sizeBytes": 2048, "localAvailable": True,
                "textStatus": "ok", "textPreview": "实验需要测量电压"
            }],
        }
        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=self.factory)
        task = self.clients[0].created[0]
        self.assertEqual(result["created"], 1)
        self.assertIn("来源：高数课程群 · 张老师 · 2026-11-30 18:00:00", task["content"])
        self.assertIn("内容：周五前提交高数作业；模板见附件，请按模板填写", task["content"])
        self.assertIn("[作业提交入口](https://school.example/submit)", task["content"])
        self.assertIn(chr(96) + "高数作业模板.docx" + chr(96) + "（Word · 本机已找到 · 2 KB）", task["content"])
        self.assertIn("摘要：实验需要测量电压", task["content"])
        self.assertNotIn("补充资料：", task["content"])
        self.assertNotIn("【校序微信消息ID:", task["content"])

    def test_late_attachment_updates_only_content_of_existing_open_task(self):
        record = {
            **self.record,
            "attachments": [{
                "kind": "file", "name": "实验模板.pdf", "extension": "pdf",
                "sizeBytes": 1024, "localAvailable": True
            }],
        }
        marker = ticktick_mcp._marker(record["messageKey"])
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "existing-task", "projectId": "project-review", "status": 0,
                "title": record["title"], "content": "来源：高数课程群\n内容：周五前提交高数作业\n" + marker
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 1)
        update_call = next(args for name, args in clients[0].calls if name == "update_task")
        self.assertEqual(update_call["task_id"], "existing-task")
        self.assertIn("实验模板.pdf", update_call["task"]["content"])
        self.assertNotIn("title", update_call["task"])
        self.assertNotIn("dueDate", update_call["task"])


    def test_completed_task_is_not_updated_when_late_resource_arrives(self):
        record = {
            **self.record,
            "noticeKey": "z" * 43,
            "attachments": [{
                "kind": "file", "name": "归档模板.docx", "extension": "docx",
                "sizeBytes": 128, "localAvailable": True
            }],
        }
        marker = ticktick_mcp._notice_marker(record["noticeKey"])
        clients = []

        def factory(token):
            client = FakeClient(token)
            # Completed-task providers may omit status in individual rows.
            client.completed_tasks = [{
                "id": "completed-task", "title": record["title"], "content": marker
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 0)
        self.assertFalse(any(name == "update_task" for name, _ in clients[0].calls))


    def test_reposted_notice_updates_existing_task_instead_of_creating_duplicate(self):
        notice_key = "n" * 43
        record = {
            **self.record,
            "noticeKey": notice_key,
            "sourceMessage": "老师再次提醒：本周五前提交高数作业",
            "sourceMessages": ["老师再次提醒：本周五前提交高数作业"],
        }
        notice_marker = ticktick_mcp._notice_marker(notice_key)
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "notice-task", "projectId": "project-review", "status": 0,
                "title": record["title"], "content": "来源：高数课程群\n内容：周五前提交高数作业\n" + notice_marker
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 1)
        update_call = next(args for name, args in clients[0].calls if name == "update_task")
        self.assertIn("再次通知：", update_call["task"]["content"])
        self.assertNotIn("【校序微信消息ID:", update_call["task"]["content"])
        self.assertNotIn("【校序微信通知ID:", update_call["task"]["content"])
        self.assertNotIn("title", update_call["task"])

    def test_reschedule_notice_updates_existing_task_and_keeps_history(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        old_notice = ticktick_mcp._notice_marker("o" * 43)
        task_marker = ticktick_mcp._task_marker(task_key)
        chat_marker = ticktick_mcp._chat_marker(chat_key)
        old_message = ticktick_mcp._marker("old-message-key")
        record = {
            **self.record,
            "messageKey": "new-message-key",
            "sourceMessageKeys": ["new-message-key", "new-followup-key"],
            "noticeKey": "n" * 43,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "action": "reschedule",
            "title": "延期到下周一提交高数作业",
            "sourceMessage": "更正：高数作业截止日期改为2026年12月7日",
            "sourceMessages": ["更正：高数作业截止日期改为2026年12月7日"],
            "deadline": {"precision": "date", "date": "2026-12-07"},
        }
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "existing-task", "projectId": "project-review", "status": 0,
                "title": "提交高数作业", "dueDate": "2026-12-04T23:59:00+08:00",
                "tags": [ticktick_mcp.SOURCE_TAG, ticktick_mcp.RETIRED_REVIEW_TAG],
                "content": "来源：高数课程群\\n内容：周五前提交高数作业\\n截止：2026-12-04\\n"
                           + old_message + "\\n" + old_notice + "\\n" + task_marker + "\\n" + chat_marker,
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result, {"created": 0, "updated": 1, "duplicates": 1, "total": 1})
        update = next(args["task"] for name, args in clients[0].calls if name == "update_task")
        self.assertEqual(update["dueDate"], "2026-12-07T23:59:00+08:00")
        self.assertIn(ticktick_mcp.CHANGE_TAG, update["tags"])
        self.assertIn("变更记录（延期/改期）", update["content"])
        self.assertIn("截止日期调整：2026-12-04 → 2026-12-07", update["content"])
        self.assertIn("更正：高数作业截止日期改为2026年12月7日", update["content"])
        self.assertNotIn("【校序微信消息ID:", update["content"])
        self.assertNotIn("【校序微信任务键:", update["content"])
        self.assertNotIn("【校序微信群键:", update["content"])
        self.assertNotIn("title", update)
        self.assertNotIn("status", update)

    def test_cancel_notice_updates_existing_task_without_completing_or_deleting(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        task_marker = ticktick_mcp._task_marker(task_key)
        chat_marker = ticktick_mcp._chat_marker(chat_key)
        record = {
            **self.record,
            "messageKey": "cancel-message-key",
            "noticeKey": "z" * 43,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "action": "cancel",
            "title": "高数作业取消",
            "sourceMessage": "通知：高数作业取消",
            "sourceMessages": ["通知：高数作业取消"],
            "deadline": {"precision": "unknown"},
        }
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "existing-task", "projectId": "project-review", "status": 0,
                "title": "提交高数作业", "dueDate": "2026-12-04T23:59:00+08:00",
                "tags": [ticktick_mcp.SOURCE_TAG, ticktick_mcp.RETIRED_REVIEW_TAG],
                "content": "来源：高数课程群\\n内容：周五前提交高数作业\\n"
                           + ticktick_mcp._marker("old-message") + "\\n" + task_marker + "\\n" + chat_marker,
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result, {"created": 0, "updated": 1, "duplicates": 1, "total": 1})
        update = next(args["task"] for name, args in clients[0].calls if name == "update_task")
        self.assertIn("变更记录（取消）", update["content"])
        self.assertIn("原任务不会被自动删除或标记完成", update["content"])
        self.assertIn(ticktick_mcp.CHANGE_TAG, update["tags"])
        self.assertNotIn("dueDate", update)
        self.assertNotIn("status", update)
        self.assertFalse(any(name in ("delete_task", "complete_task") for name, _ in clients[0].calls))

    def test_task_key_fallback_expands_same_subject_when_title_and_deadline_change(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "messageKey": "new-message-key",
            "noticeKey": "n" * 43,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "action": "reschedule",
            "title": "延期到下周一提交高数作业",
        }
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{"id": "existing-task", "title": "周五前提交高数作业"}]
            client.details["existing-task"] = {
                "id": "existing-task", "projectId": "project-review",
                "content": "来源：高数课程群\\n内容：周五前提交高数作业\\n"
                           + ticktick_mcp._task_marker(task_key) + "\\n"
                           + ticktick_mcp._chat_marker(chat_key),
            }
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertIn(("get_task_by_id", {"id": "existing-task"}), clients[0].calls)

    def test_same_subject_with_a_different_deadline_is_a_new_assignment(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "messageKey": "new-cycle-message",
            "noticeKey": "new-cycle-notice-" + "n" * 30,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "action": "create",
            "title": "下周提交高数作业",
            "deadline": {"precision": "date", "date": "2026-12-11"},
        }
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "previous-cycle", "status": 0, "projectId": "project-review",
                "title": "提交高数作业", "dueDate": "2026-12-04T23:59:00+08:00",
                "content": "来源：高数课程群 · 张老师\\n内容：提交高数作业\\n"
                           + ticktick_mcp._task_marker(task_key) + "\\n"
                           + ticktick_mcp._chat_marker(chat_key) + "\\n"
                           + ticktick_mcp._notice_marker("o" * 43),
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 1)
        self.assertEqual(result["duplicates"], 0)
        self.assertEqual(len(clients[0].created), 1)

    def test_change_notice_does_not_guess_between_multiple_open_same_subject_tasks(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "messageKey": "ambiguous-change-message",
            "noticeKey": "a" * 43,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "action": "reschedule",
            "title": "高数作业延期到下周一",
            "deadline": {"precision": "date", "date": "2026-12-07"},
        }
        marker = ticktick_mcp._task_marker(task_key)
        chat = ticktick_mcp._chat_marker(chat_key)
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [
                {"id": "task-one", "status": 0, "title": "提交高数作业",
                 "content": "来源：高数课程群\\n" + marker + "\\n" + chat},
                {"id": "task-two", "status": 0, "title": "提交高数作业",
                 "content": "来源：高数课程群\\n" + marker + "\\n" + chat},
            ]
            clients.append(client)
            return client

        with self.assertRaises(ticktick_mcp.TickTickError):
            ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(clients[0].created, [])
        self.assertFalse(any(args["task"]["id"] in ("task-one", "task-two")
                             for name, args in clients[0].calls if name == "update_task"))

    def test_legacy_task_matches_by_chat_and_subject_without_storing_internal_markers(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "messageKey": "upgrade-message-key",
            "noticeKey": "u" * 43,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "action": "reschedule",
            "title": "本周五前提交高数作业",
            "sourceMessage": "提醒：本周五前提交高数作业",
            "sourceMessages": ["提醒：本周五前提交高数作业"],
        }
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{"id": "legacy-task", "title": "周五前提交高数作业"}]
            client.details["legacy-task"] = {
                "id": "legacy-task", "projectId": "project-review",
                "content": "来源：高数课程群 · 张老师 · 2026-11-29 18:00:00\\n内容：周五前提交高数作业",
            }
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 1)
        update = next(args["task"] for name, args in clients[0].calls if name == "update_task")
        self.assertNotIn("【校序微信", update["content"])

    def test_missing_create_id_fails_closed(self):
        class BadClient(FakeClient):
            def call(self, name, args):
                if name == "create_task":
                    return {}
                return super().call(name, args)

        with self.assertRaises(ticktick_mcp.TickTickError):
            ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=BadClient)


    def test_role_priority_is_written_to_ticktick_task(self):
        record = {**self.record, "priority": 5, "priorityReason": "本人职务匹配：学习委员", "senderRole": "teacher", "scopeStatus": "unscoped"}
        ticktick_mcp.sync_records("x" * 32, [record], client_factory=self.factory)
        task = self.clients[0].created[0]
        self.assertEqual(task["priority"], 5)
        self.assertIn("优先级依据：本人职务匹配：学习委员", task["content"])
        self.assertIn("发言人角色：老师/上级", task["content"])
        self.assertIn("适用范围：通知未明确限定对象", task["content"])

    def test_existing_task_priority_only_increases(self):
        record = {**self.record, "priority": 5, "priorityReason": "老师/上级通知"}
        marker = ticktick_mcp._marker(record["messageKey"])
        clients = []
        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{"id": "existing-priority", "projectId": "project-review", "status": 0, "priority": 1, "title": record["title"], "content": "已有任务\n" + marker}]
            clients.append(client)
            return client
        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["updated"], 1)
        update = next(args["task"] for name,args in clients[0].calls if name=="update_task")
        self.assertEqual(update["priority"], 5)
        self.assertIn("优先级依据：老师/上级通知", update["content"])
        clients.clear()
        record = {**record, "priority": 3}
        def lower_factory(token):
            client = FakeClient(token)
            client.open_tasks = [{"id": "existing-priority", "projectId": "project-review", "status": 0, "priority": 5, "title": record["title"], "content": "已有任务\n" + marker}]
            clients.append(client)
            return client
        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=lower_factory)
        # Missing idempotency markers may still be backfilled, but a lower
        # incoming priority must never be included in the update payload.
        self.assertEqual(result["updated"], 1)
        update = next(args["task"] for name,args in clients[0].calls if name=="update_task")
        self.assertNotIn("priority", update)

    def test_cross_project_semantic_duplicate_prefers_canonical_task(self):
        record = {
            **self.record,
            "messageKey": "new-reader-message",
            "taskKey": "t" * 43,
            "chatKey": "c" * 43,
            "chatLabel": "2026110班",
            "taskSubject": "传承红色薪火笃行青春担当主题线上活动面向全校青年征集作品",
            "kind": "activity",
            "title": "为纪念一二九爱国运动开展传承红色薪火主题作品征集",
            "sourceMessages": ["传承红色薪火笃行青春担当主题线上活动面向全校青年征集作品"],
            "links": [],
            "linkCards": [],
            "attachments": [],
            "deadline": {"precision": "date", "date": "2026-12-05"},
        }
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.projects.append({"id": "project-legacy", "name": ticktick_mcp.LEGACY_PROJECT, "closed": True})
            client.open_tasks = [
                {
                    "id": "canonical", "projectId": "project-review", "status": 0,
                    "title": "参加「传承红色薪火」主题作品征集",
                    "dueDate": "2026-12-05T23:59:00+08:00",
                    "columnId": "column-activity",
                    "tags": [ticktick_mcp.SOURCE_TAG],
                    "content": "来源：2026110班 · 袁钰洁\\n\\n### 微信原文\\n> 传承红色薪火笃行青春担当主题线上活动面向全校青年征集作品",
                },
                {
                    "id": "legacy-copy", "projectId": "project-legacy", "status": 0,
                    "title": "原始微信群通知",
                    "content": "来源：2026110班 · 袁钰洁\\n" + ticktick_mcp._marker("old-message")
                               + "\\n" + ticktick_mcp._task_marker("t" * 43),
                },
            ]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 0)
        self.assertEqual(clients[0].created, [])
        self.assertFalse(any(name == "move_task" for name, _ in clients[0].calls))

    def test_unique_legacy_task_is_moved_to_canonical_project_and_markers_are_stripped(self):
        record = {
            **self.record,
            "messageKey": "cet-ticket-message",
            "kind": "exam",
            "taskSubject": "四级准考证打印",
            "chatLabel": "四级通知群",
            "title": "打印四级准考证",
            "sourceMessage": "请及时打印四级准考证",
            "sourceMessages": ["请及时打印四级准考证"],
            "deadline": {"precision": "unknown"},
        }
        marker = ticktick_mcp._marker(record["messageKey"])
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.projects.extend([
                {"id": "project-legacy", "name": ticktick_mcp.LEGACY_PROJECT, "closed": True},
                {"id": "project-legacy-active-empty", "name": ticktick_mcp.LEGACY_PROJECT, "closed": False},
            ])
            client.open_tasks = [{
                "id": "legacy-cet", "projectId": "project-legacy", "status": 0,
                "title": "打印四级准考证",
                "tags": [ticktick_mcp.SOURCE_TAG, ticktick_mcp.RETIRED_REVIEW_TAG],
                "content": "来源：四级通知群 · 班委\\n内容：请及时打印四级准考证\\n" + marker,
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 1)
        update = next(args["task"] for name, args in clients[0].calls if name == "update_task")
        self.assertEqual(update["projectId"], "project-review")
        self.assertEqual(update["columnId"], "column-exam")
        self.assertEqual(update["tags"], [ticktick_mcp.SOURCE_TAG])
        self.assertNotIn("【校序微信消息ID:", update["content"])

    def test_repeat_sync_of_new_task_is_idempotent_without_persisting_message_ids(self):
        client = FakeClient("x" * 32)

        def factory(token):
            return client

        first = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        second = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(first["created"], 1)
        self.assertEqual(second["created"], 0)
        self.assertEqual(second["duplicates"], 1)
        self.assertEqual(len(client.created), 1)
        self.assertNotIn("【校序微信消息ID:", client.created[0]["content"])


    def test_completed_legacy_task_migrates_without_changing_completion_state(self):
        record = {
            **self.record,
            "messageKey": "completed-legacy-message",
            "kind": "exam",
            "taskSubject": "四级准考证打印",
            "chatLabel": "四级通知群",
            "title": "打印四级准考证",
            "sourceMessage": "请及时打印四级准考证",
            "sourceMessages": ["请及时打印四级准考证"],
            "deadline": {"precision": "unknown"},
        }
        marker = ticktick_mcp._marker(record["messageKey"])
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.projects.append({"id": "project-legacy", "name": ticktick_mcp.LEGACY_PROJECT, "closed": True})
            client.completed_tasks = [{
                "id": "completed-legacy", "projectId": "project-legacy",
                "title": "打印四级准考证", "content": "来源：四级通知群\\n" + marker,
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 1)
        update = next(args["task"] for name, args in clients[0].calls if name == "update_task")
        self.assertEqual(update["projectId"], "project-review")
        self.assertEqual(update["columnId"], "column-exam")
        self.assertNotIn("status", update)
        self.assertNotIn("dueDate", update)
        self.assertNotIn("【校序微信消息ID:", update["content"])


    def test_abandoned_legacy_task_without_internal_markers_is_not_recreated(self):
        source = "学姐给我们找的去年的期末高数卷子 同学们私下看看就好不要乱传啦"
        record = {
            **self.record,
            "messageKey": "legacy-no-marker-message",
            "taskSubject": "整理高数学习资料",
            "title": "整理高数学习资料",
            "chatLabel": "110警察小分队",
            "sourceMessage": source,
            "sourceMessages": [source],
            "deadline": {"precision": "unknown"},
        }
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.projects.append({
                "id": "project-legacy",
                "name": ticktick_mcp.LEGACY_PROJECT,
                "closed": True,
            })
            client.open_tasks = [{
                "id": "abandoned-no-marker",
                "projectId": "project-legacy",
                "status": -1,
                "title": source,
                "content": (
                    "来源：110警察小分队 · 袁钰洁 · 2026-12-01 19:06:31\n\n"
                    f"内容：{source}\n\n"
                    "已合并到「微信读取」中的对应任务；此记录仅作历史保留。"
                ),
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["updated"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(clients[0].created, [])
        self.assertFalse(any(name == "update_task" for name, _ in clients[0].calls))
        filter_call = next(args for name, args in clients[0].calls if name == "filter_tasks")
        self.assertEqual(
            filter_call["filter"]["projectIds"],
            ["project-review", "project-legacy"],
        )

    def test_abandoned_legacy_task_stays_archived_and_is_not_recreated(self):
        record = {
            **self.record,
            "messageKey": "abandoned-legacy-message",
            "taskSubject": "高数作业",
        }
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.projects.append({"id": "project-legacy", "name": ticktick_mcp.LEGACY_PROJECT, "closed": True})
            client.open_tasks = [{
                "id": "abandoned-copy", "projectId": "project-legacy", "status": -1,
                "title": "提交高数作业",
                "content": "来源：高数课程群\\n内容：周五前提交高数作业\\n"
                           + ticktick_mcp._marker(record["messageKey"]),
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["updated"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(clients[0].created, [])
        self.assertFalse(any(name == "update_task" for name, _ in clients[0].calls))


    def test_summarized_completed_task_matches_by_chat_sender_and_source_minute(self):
        source = "参加考试学生登录四六级官网打印四六级准考证。"
        record = {
            **self.record, "messageKey": "cet4-source-message",
            "title": source, "taskSubject": "打印四六级准考证",
            "kind": "exam", "chatLabel": "2026110班",
            "senderName": "[编号]高宇阳", "sentAt": "2026-12-01 19:19:51",
            "sourceMessage": source, "sourceMessages": [source],
            "deadline": {"precision": "unknown"},
        }
        clients = []
        def factory(token):
            client = FakeClient(token)
            client.completed_tasks = [{
                "id": "completed-cet4", "projectId": "project-review",
                "title": "打印 CET-4 准考证",
                "completedTime": "2026-12-02T14:06:27+0800",
                "content": (
                    "来源：2026110班 · 高宇阳 · 2026-12-01 19:19:51\n\n"
                    "执行要点：登录全国大学英语四六级考试官网并打印准考证"
                ),
            }]
            clients.append(client)
            return client
        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 0)
        self.assertFalse(any(name in ("create_task", "update_task")
                             for name, _ in clients[0].calls))
        different_minute = {**record, "sentAt": "2026-12-01 19:20:51"}
        content = clients[0].completed_tasks[0]["content"]
        self.assertFalse(ticktick_mcp._source_timestamp_matches(different_minute, content))
        self.assertFalse(ticktick_mcp._source_timestamp_matches(
            {**record, "chatLabel": "其他群"}, content
        ))
        self.assertFalse(ticktick_mcp._source_timestamp_matches(
            {**record, "senderName": "其他发言人"}, content
        ))
        legacy_summary = (
            "来源：2026110班 · 高宇阳\n"
            "发送时间：2026年12月1日 19:19\n\n"
            "执行要点：打印四六级准考证"
        )
        self.assertTrue(ticktick_mcp._source_timestamp_matches(record, legacy_summary))

    def test_read_only_audit_includes_all_duplicate_legacy_projects_and_reports_copies(self):
        record = {
            **self.record,
            "messageKey": "multi-legacy-source",
            "sourceMessages": [self.record["sourceMessage"]],
        }
        marker = ticktick_mcp._marker(record["messageKey"])
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.projects.extend([
                {"id": "legacy-closed", "name": ticktick_mcp.LEGACY_PROJECT, "closed": True},
                {"id": "legacy-active", "name": ticktick_mcp.LEGACY_PROJECT, "closed": False},
            ])
            source_line = "来源：高数课程群 · 张老师 · 2026-11-30 18:00:00"
            client.open_tasks = [
                {
                    "id": "canonical-task", "projectId": "project-review", "status": 0,
                    "title": "提交高数作业",
                    "content": source_line + "\n内容：周五前提交高数作业",
                },
                {
                    "id": "legacy-task", "projectId": "legacy-active", "status": 0,
                    "title": "提交高数作业",
                    "content": source_line + "\n内容：周五前提交高数作业\n" + marker,
                },
                {
                    "id": "unrelated-copy", "projectId": "project-review", "status": 0,
                    "title": "提交高数作业",
                    "content": "来源：另一个群 · 张老师 · 2026-11-30 18:00:00\n内容：周五前提交高数作业",
                },
            ]
            clients.append(client)
            return client

        result = ticktick_mcp.audit_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["existing"], 1)
        self.assertEqual(result["unmatched"], 0)
        self.assertEqual(result["review"], 0)
        self.assertEqual(result["duplicateCopies"], 1)
        item = result["items"][0]
        self.assertEqual(item["projectName"], ticktick_mcp.TARGET_PROJECT)
        self.assertEqual(item["duplicateCopies"], 1)
        self.assertEqual(len(item["copies"]), 2)
        self.assertEqual(
            {copy["projectId"] for copy in item["copies"]},
            {"project-review", "legacy-active"},
        )
        filter_call = next(args for name, args in clients[0].calls if name == "filter_tasks")
        self.assertEqual(
            filter_call["filter"]["projectIds"],
            ["project-review", "legacy-closed", "legacy-active"],
        )
        names = [name for name, _ in clients[0].calls]
        for forbidden in ("create_project", "create_column", "create_tag", "create_task",
                          "update_task", "complete_task", "delete_task"):
            self.assertNotIn(forbidden, names)

    def test_sync_deduplicates_across_multiple_legacy_projects_without_duplicate_create(self):
        record = {**self.record, "links": [], "linkCards": [], "attachments": []}
        marker = ticktick_mcp._marker(record["messageKey"])
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.projects.extend([
                {"id": "legacy-closed", "name": ticktick_mcp.LEGACY_PROJECT, "closed": True},
                {"id": "legacy-active", "name": ticktick_mcp.LEGACY_PROJECT, "closed": False},
            ])
            source_line = "来源：高数课程群 · 张老师 · 2026-11-30 18:00:00"
            client.open_tasks = [
                {
                    "id": "canonical-task", "projectId": "project-review", "status": 0,
                    "title": "提交高数作业",
                    "content": source_line + "\n内容：周五前提交高数作业",
                },
                {
                    "id": "legacy-task", "projectId": "legacy-active", "status": 0,
                    "title": "提交高数作业",
                    "content": source_line + "\n内容：周五前提交高数作业\n" + marker,
                },
                {
                    "id": "unrelated-copy", "projectId": "project-review", "status": 0,
                    "title": "提交高数作业",
                    "content": "来源：另一个群 · 张老师 · 2026-11-30 18:00:00\n内容：周五前提交高数作业",
                },
            ]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["updated"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(clients[0].created, [])
        filter_call = next(args for name, args in clients[0].calls if name == "filter_tasks")
        self.assertEqual(
            filter_call["filter"]["projectIds"],
            ["project-review", "legacy-closed", "legacy-active"],
        )

    def test_read_only_audit_reports_existing_and_unmatched_without_writes(self):
        existing = {**self.record, "sourceMessages": [self.record["sourceMessage"]]}
        unmatched = {
            **self.record, "messageKey": "unmatched-english-message",
            "title": "准备英语四级考试资料", "taskSubject": "英语四级考试资料",
            "chatLabel": "英语通知群", "sourceMessage": "请大家准备英语四级考试资料",
            "sourceMessages": ["请大家准备英语四级考试资料"],
            "deadline": {"precision": "unknown"},
        }
        clients = []
        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "existing-homework", "projectId": "project-review",
                "status": 0, "title": "提交高数作业",
                "dueDate": "2026-12-04T23:59:00+08:00",
                "content": "来源：高数课程群 · 张老师 · 2026-11-30 18:00:00\n内容：周五前提交高数作业",
            }]
            clients.append(client)
            return client
        result = ticktick_mcp.audit_records("x" * 32, [existing, unmatched], client_factory=factory)
        self.assertEqual(result["existing"], 1)
        self.assertEqual(result["unmatched"], 1)
        self.assertEqual(result["review"], 0)
        self.assertEqual(result["total"], 2)
        self.assertEqual([item["status"] for item in result["items"]], ["existing", "unmatched"])
        names = [name for name, _ in clients[0].calls]
        self.assertIn("filter_tasks", names)
        self.assertIn("list_completed_tasks_by_date", names)
        for forbidden in ("create_project", "create_column", "create_tag", "create_task",
                          "update_task", "complete_task", "delete_task", "list_columns"):
            self.assertNotIn(forbidden, names)


    def test_project_lookup_pages_past_first_hundred_projects(self):
        class PagedClient:
            def __init__(inner):
                inner.calls = []

            def call(inner, name, arguments):
                self.assertEqual(name, "list_projects")
                inner.calls.append(arguments)
                offset = arguments["offset"]
                if offset == 0:
                    return {"result": [
                        {"id": f"project-{index}", "name": f"普通项目 {index}"}
                        for index in range(100)
                    ]}
                if offset == 100:
                    return {"result": [
                        {"id": "legacy-after-first-page",
                         "name": ticktick_mcp.LEGACY_PROJECT, "closed": True}
                    ]}
                return {"result": []}

        client = PagedClient()
        self.assertEqual(
            ticktick_mcp._find_project_ids(
                client, ticktick_mcp.LEGACY_PROJECT, include_closed=True
            ),
            ["legacy-after-first-page"],
        )
        self.assertEqual(
            [call["offset"] for call in client.calls],
            [0, 100],
        )

    def test_project_lookup_fails_closed_when_provider_repeats_a_full_page(self):
        class RepeatingClient:
            def call(inner, name, arguments):
                self.assertEqual(name, "list_projects")
                return {"result": [
                    {"id": f"project-{index}", "name": f"普通项目 {index}"}
                    for index in range(100)
                ]}

        with self.assertRaisesRegex(
            ticktick_mcp.TickTickError, "分页重复"
        ):
            ticktick_mcp._find_project_ids(
                RepeatingClient(), ticktick_mcp.LEGACY_PROJECT, include_closed=True
            )


if __name__ == "__main__":
    unittest.main()
