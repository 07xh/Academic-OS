import unittest

import ticktick_mcp


class FakeClient:
    def __init__(self, token):
        self.token = token
        self.calls = []
        self.projects = [{"id": "project-wechat", "name": ticktick_mcp.SOURCE_PROJECT}]
        self.columns = [
            {"id": "column-review", "name": ticktick_mcp.REVIEW_COLUMN},
            {"id": "column-homework", "name": "作业学习"},
            {"id": "column-activity", "name": "活动通知"},
            {"id": "column-exam", "name": "考试安排"},
        ]
        self.tags = [
            {"name": ticktick_mcp.REVIEW_TAG},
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
        if name == "create_project":
            self.created_projects.append(args["name"])
            project = {"id": "project-created", "name": args["name"]}
            self.projects.append(project)
            return project
        if name == "list_columns":
            if args != {"project_id": "project-wechat"}:
                raise AssertionError("list_columns must target the canonical WeChat project")
            return {"result": list(self.columns)}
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
            return {"id": "task-" + str(len(self.created))}
        if name == "update_task":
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
            "kind": "homework",
            "scopeStatus": "matched",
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

    def test_assistant_formatted_existing_task_is_matched_without_internal_ids(self):
        record = {
            **self.record,
            "taskSubject": "高数作业",
            "sourceMessages": ["周五前提交高数作业"],
        }
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "assistant-task",
                "projectId": "project-wechat",
                "status": 0,
                "title": "完成高数作业并提交",
                "dueDate": "2026-12-04T23:59:00+08:00",
                "content": (
                    "**来源**：`高数课程群` · 张老师\\n"
                    "**发送时间**：2026年11月30日 18:00\\n"
                    "### 执行要点\\n完成高数作业\\n"
                    "### 微信原文\\n> 周五前提交高数作业"
                ),
            }]
            client_holder.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 0)
        self.assertEqual(client_holder[0].created, [])
        self.assertFalse(any(name == "update_task" for name, _ in client_holder[0].calls))

    def test_creates_task_in_single_wechat_project_and_category_column(self):
        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=self.factory)
        self.assertEqual(result, {"created": 1, "updated": 0, "duplicates": 0, "total": 1})
        task = self.clients[0].created[0]
        self.assertEqual(task["title"], "提交高数作业")
        self.assertEqual(task["projectId"], "project-wechat")
        self.assertEqual(task["columnId"], "column-homework")
        self.assertEqual(task["tags"], [ticktick_mcp.SOURCE_TAG])
        self.assertEqual(task["priority"], 0)
        self.assertIn("来源：高数课程群 · 张老师 · 2026-11-30 18:00:00", task["content"])
        self.assertIn("内容：周五前提交高数作业", task["content"])
        self.assertIn("[打开链接](https://school.example/report)", task["content"])
        self.assertNotIn("access_token=secret", task["content"])
        for internal_marker in ("校序微信消息ID", "校序微信通知ID", "校序微信任务键", "校序微信群键"):
            self.assertNotIn(internal_marker, task["content"])
        self.assertEqual(task["dueDate"], "2026-12-04T23:59:00+08:00")
        self.assertNotIn("状态：待人工确认", task["content"])
        names = [name for name, _ in self.clients[0].calls]
        self.assertIn("list_projects", names)
        self.assertIn("filter_tasks", names)
        filter_args = next(args for name, args in self.clients[0].calls if name == "filter_tasks")
        self.assertEqual(filter_args["filter"]["status"], [0, -1])
        self.assertEqual(filter_args["filter"]["projectIds"], ["project-wechat"])
        completed_args = next(args for name, args in self.clients[0].calls if name == "list_completed_tasks_by_date")
        self.assertEqual(completed_args["search"]["projectIds"], ["project-wechat"])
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
        self.assertNotIn("校序微信任务键", task["content"])
        self.assertNotIn("校序微信群键", task["content"])

    def test_creates_permanent_source_tag_when_missing(self):
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.tags = [{"name": ticktick_mcp.REVIEW_TAG}]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(result["created"], 1)
        created = [args["tag"]["name"] for name, args in clients[0].calls if name == "create_tag"]
        self.assertIn(ticktick_mcp.SOURCE_TAG, created)
        self.assertIn(ticktick_mcp.CHANGE_TAG, created)
        self.assertEqual(clients[0].created[0]["tags"], [ticktick_mcp.SOURCE_TAG])

    def test_missing_source_project_fails_closed_without_creating_another_project(self):
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            client.projects = []
            client_holder.append(client)
            return client

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "未找到「微信读取」项目"):
            ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(client_holder[0].created_projects, [])
        self.assertEqual(client_holder[0].created, [])
        self.assertFalse(any(name == "create_project" for name, _ in client_holder[0].calls))

    def test_multiple_source_projects_fail_closed(self):
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            client.projects.append({"id": "project-wechat-duplicate", "name": ticktick_mcp.SOURCE_PROJECT})
            client_holder.append(client)
            return client

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "存在多个「微信读取」项目"):
            ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(client_holder[0].created, [])
        self.assertFalse(any(name == "create_project" for name, _ in client_holder[0].calls))

    def test_missing_required_column_fails_closed_before_task_write(self):
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            client.columns = [row for row in client.columns if row["name"] != "考试安排"]
            client_holder.append(client)
            return client

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "缺少必要分栏"):
            ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(client_holder[0].created, [])

    def test_kind_routes_to_existing_wechat_columns(self):
        cases = [
            ("homework", "column-homework"),
            ("exam", "column-exam"),
            ("signup", "column-activity"),
            ("activity", "column-activity"),
        ]
        for kind, expected_column in cases:
            with self.subTest(kind=kind):
                record = {**self.record, "kind": kind, "scopeStatus": "matched"}
                result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=self.factory)
                self.assertEqual(result["created"], 1)
                self.assertEqual(self.clients[-1].created[0]["columnId"], expected_column)

    def test_uncertain_or_change_notice_goes_only_to_review_column(self):
        cases = [
            {**self.record, "scopeStatus": "unscoped"},
            {**self.record, "deadline": {"precision": "ambiguous", "expression": "下周"}},
            {**self.record, "action": "reschedule"},
            {**self.record, "kind": "signup", "sourceMessage": "报名资格符合条件后提交申请"},
        ]
        for record in cases:
            with self.subTest(record=record):
                result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=self.factory)
                self.assertEqual(result["created"], 1)
                task = self.clients[-1].created[0]
                self.assertEqual(task["columnId"], "column-review")
                self.assertIn(ticktick_mcp.REVIEW_TAG, task["tags"])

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
        self.assertEqual(client_holder[0].created[0]["projectId"], "project-wechat")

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
        self.assertNotIn("校序微信消息ID", task["content"])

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
                "id": "existing-task", "projectId": "project-wechat", "status": 0,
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
                "id": "notice-task", "projectId": "project-wechat", "status": 0,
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
        self.assertNotIn("校序微信消息ID", update_call["task"]["content"])
        self.assertNotIn("校序微信通知ID", update_call["task"]["content"])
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
                "id": "existing-task", "projectId": "project-wechat", "status": 0,
                "title": "提交高数作业", "dueDate": "2026-12-04T23:59:00+08:00",
                "tags": [ticktick_mcp.SOURCE_TAG, ticktick_mcp.REVIEW_TAG],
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
        for internal_marker in ("校序微信消息ID", "校序微信通知ID", "校序微信任务键", "校序微信群键"):
            self.assertNotIn(internal_marker, update["content"])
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
                "id": "existing-task", "projectId": "project-wechat", "status": 0,
                "title": "提交高数作业", "dueDate": "2026-12-04T23:59:00+08:00",
                "tags": [ticktick_mcp.SOURCE_TAG, ticktick_mcp.REVIEW_TAG],
                "content": "来源：高数课程群\\n内容：周五前提交高数作业\\n"
                           + ticktick_mcp._marker("old-message") + "\\n" + task_marker + "\\n" + chat_marker,
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result, {"created": 0, "updated": 1, "duplicates": 1, "total": 1})
        update = next(args["task"] for name, args in clients[0].calls if name == "update_task")
        self.assertIn("变更记录（取消）", update["content"])
        self.assertIn("原任务未自动删除或标记完成", update["content"])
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
                "id": "existing-task", "projectId": "project-wechat",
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

    def test_quoted_followup_uses_original_task_key_even_when_action_is_create(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "messageKey": "quoted-followup-message",
            "sourceMessageKeys": ["quoted-followup-message"],
            "noticeKey": "quoted-followup-notice-" + "n" * 20,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "quotedFollowup": True,
            "action": "create",
            "title": "周五前提交高数作业",
            "sourceMessage": "补充：请使用新的实验报告模板",
            "sourceMessages": ["补充：请使用新的实验报告模板"],
        }
        task_marker = ticktick_mcp._task_marker(task_key)
        chat_marker = ticktick_mcp._chat_marker(chat_key)
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "original-task", "status": 0, "projectId": "project-wechat",
                "title": "提交高数作业",
                "content": "来源：高数课程群\\n内容：周五前提交高数作业\\n"
                           + task_marker + "\\n" + chat_marker,
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 1)
        update = next(args for name, args in clients[0].calls if name == "update_task")
        self.assertEqual(update["task_id"], "original-task")
        self.assertNotIn("校序微信消息ID", update["task"]["content"])
        self.assertIn("再次通知：", update["task"]["content"])
        self.assertIn("补充：请使用新的实验报告模板", update["task"]["content"])

    def test_ambiguous_quoted_followup_fails_closed_instead_of_creating_duplicate(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "messageKey": "ambiguous-quoted-reply",
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "quotedFollowup": True,
            "action": "create",
        }
        marker = ticktick_mcp._task_marker(task_key)
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [
                {"id": "task-one", "status": 0, "title": "提交高数作业", "content": marker},
                {"id": "task-two", "status": 0, "title": "提交高数作业", "content": marker},
            ]
            clients.append(client)
            return client

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "引用回复匹配到多个同主题任务"):
            ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(clients[0].created, [])

    def test_two_consecutive_syncs_are_idempotent_and_new_deadline_creates_new_cycle(self):
        shared_tasks = []
        clients = []
        record = {
            **self.record,
            "taskKey": "t" * 43,
            "chatKey": "c" * 43,
            "taskSubject": "高数作业",
            "sourceMessages": ["周五前提交高数作业"],
        }

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = shared_tasks
            original_call = client.call

            def stateful_call(name, args):
                if name == "create_task":
                    client.calls.append((name, args))
                    task_id = "shared-task-" + str(len(shared_tasks) + 1)
                    client.created.append(args["task"])
                    shared_tasks.append({
                        "id": task_id,
                        "status": 0,
                        **args["task"],
                    })
                    return {"id": task_id}
                return original_call(name, args)

            client.call = stateful_call
            clients.append(client)
            return client

        second_record = {
            **self.record,
            "messageKey": "second-message-hash",
            "noticeKey": "second-notice-" + "n" * 30,
            "taskKey": "u" * 43,
            "chatKey": "c" * 43,
            "title": "提交电路实验报告",
            "taskSubject": "电路实验报告",
            "sourceMessage": "周五前提交电路实验报告",
            "sourceMessages": ["周五前提交电路实验报告"],
        }
        batch = [record, second_record]

        first = ticktick_mcp.sync_records("x" * 32, batch, client_factory=factory)
        self.assertEqual(first["created"], 2)
        self.assertEqual(first["duplicates"], 0)
        self.assertEqual(len(shared_tasks), 2)

        second = ticktick_mcp.sync_records("x" * 32, batch, client_factory=factory)
        self.assertEqual(second["created"], 0)
        self.assertEqual(second["duplicates"], 2)
        self.assertEqual(second["updated"], 0)
        self.assertEqual(len(shared_tasks), 2)

        next_cycle = {
            **record,
            "messageKey": "next-week-message",
            "noticeKey": "next-week-notice-" + "n" * 30,
            "title": "下周提交高数作业",
            "sourceMessage": "下周五前提交高数作业",
            "sourceMessages": ["下周五前提交高数作业"],
            "deadline": {"precision": "date", "date": "2026-12-11"},
            "sentAt": "2026-12-01 18:05:00",
        }
        third = ticktick_mcp.sync_records("x" * 32, [next_cycle], client_factory=factory)
        self.assertEqual(third["created"], 1)
        self.assertEqual(third["duplicates"], 0)
        self.assertEqual(len(shared_tasks), 3)
        self.assertEqual(
            sum(task["dueDate"] == "2026-12-04T23:59:00+08:00" for task in shared_tasks),
            2,
        )
        self.assertEqual(
            sum(task["dueDate"] == "2026-12-11T23:59:00+08:00" for task in shared_tasks),
            1,
        )

    def test_same_task_key_and_same_deadline_is_duplicate_when_message_ids_change(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "messageKey": "new-message-id",
            "noticeKey": "new-notice-" + "n" * 33,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "sourceMessages": ["周五前提交高数作业"],
        }
        task_marker = ticktick_mcp._task_marker(task_key)
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "original-task", "status": 0, "projectId": "project-wechat",
                "title": "提交高数作业",
                "dueDate": "2026-12-04T23:59:00+08:00",
                "content": "来源：高数课程群 · 张老师\\n内容：周五前提交高数作业\\n"
                           + task_marker + "\\n" + ticktick_mcp._chat_marker(chat_key),
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 1)
        self.assertEqual(len(clients[0].created), 0)
        update = next(args for name, args in clients[0].calls if name == "update_task")
        self.assertEqual(update["task_id"], "original-task")
        self.assertNotIn("校序微信消息ID", update["task"]["content"])

    def test_same_source_text_matches_even_if_replayed_deadline_is_missing(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "messageKey": "same-source-new-id",
            "noticeKey": "same-source-new-notice-" + "n" * 20,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "deadline": {"precision": "unknown"},
            "sourceMessages": ["周五前提交高数作业"],
        }
        marker = ticktick_mcp._task_marker(task_key)
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "existing-task-with-date",
                "status": 0,
                "title": "提交高数作业",
                "dueDate": "2026-12-04T23:59:00+08:00",
                "content": "来源：高数课程群\\n内容：周五前提交高数作业\\n" + marker,
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(len(clients[0].created), 0)

    def test_same_task_key_with_unknown_existing_cycle_fails_closed(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "messageKey": "replayed-with-new-id",
            "noticeKey": "different-notice-" + "n" * 25,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "sourceMessages": ["另一条措辞不同的高数作业提醒"],
        }
        marker = ticktick_mcp._task_marker(task_key)
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "existing-unknown-cycle",
                "status": 0,
                "title": "提交高数作业",
                "content": "来源：高数课程群\\n" + marker,
            }]
            clients.append(client)
            return client

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "无法确认是否属于同一截止周期"):
            ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(clients[0].created, [])

    def test_legacy_create_matches_same_chat_subject_and_due_date(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
            "sourceMessages": ["周五前提交高数作业"],
        }
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "legacy-task", "status": 0, "projectId": "project-wechat",
                "title": "提交高数作业",
                "dueDate": "2026-12-04T23:59:00+08:00",
                "content": "来源：高数课程群 · 张老师 · 2026-11-30 18:00:00\\n"
                           "内容：周五前提交高数作业\\n截止：2026-12-04",
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 0)
        self.assertEqual(len(clients[0].created), 0)
        self.assertFalse(any(name == "update_task" for name, _ in clients[0].calls))

    def test_completed_same_task_cycle_is_not_recreated(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
        }
        marker = ticktick_mcp._task_marker(task_key)
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.completed_tasks = [{
                "id": "completed-task", "status": 2,
                "title": "提交高数作业",
                "dueDate": "2026-12-04T23:59:00+08:00",
                "content": "来源：高数课程群\\n内容：周五前提交高数作业\\n" + marker,
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 0)
        self.assertEqual(len(clients[0].created), 0)

    def test_same_subject_from_another_chat_is_not_legacy_duplicate(self):
        task_key = "t" * 43
        chat_key = "c" * 43
        record = {
            **self.record,
            "taskKey": task_key,
            "chatKey": chat_key,
            "taskSubject": "高数作业",
        }
        clients = []

        def factory(token):
            client = FakeClient(token)
            client.open_tasks = [{
                "id": "other-chat-task", "status": 0,
                "title": "提交高数作业",
                "dueDate": "2026-12-04T23:59:00+08:00",
                "content": "来源：另一课程群 · 张老师\\n内容：周五前提交高数作业",
            }]
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 1)
        self.assertEqual(result["duplicates"], 0)
        self.assertEqual(len(clients[0].created), 1)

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
                "id": "previous-cycle", "status": 0, "projectId": "project-wechat",
                "title": "提交高数作业",
                "dueDate": "2026-12-04T23:59:00+08:00",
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

        with self.assertRaisesRegex(ticktick_mcp.TickTickError, "变更通知匹配到多个同主题任务"):
            ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(clients[0].created, [])

    def test_legacy_task_matches_by_exact_chat_and_subject_then_gets_stable_markers(self):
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
                "id": "legacy-task", "projectId": "project-wechat",
                "content": "来源：高数课程群 · 张老师 · 2026-11-29 18:00:00\\n内容：周五前提交高数作业",
            }
            clients.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=factory)
        self.assertEqual(result["created"], 0)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["updated"], 1)
        update = next(args["task"] for name, args in clients[0].calls if name == "update_task")
        self.assertNotIn("校序微信消息ID", update["content"])
        self.assertNotIn("校序微信任务键", update["content"])
        self.assertNotIn("校序微信群键", update["content"])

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
            client.open_tasks = [{"id": "existing-priority", "projectId": "project-wechat", "status": 0, "priority": 1, "title": record["title"], "content": "已有任务\n" + marker}]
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
            client.open_tasks = [{"id": "existing-priority", "projectId": "project-wechat", "status": 0, "priority": 5, "title": record["title"], "content": "已有任务\n" + marker}]
            clients.append(client)
            return client
        result = ticktick_mcp.sync_records("x" * 32, [record], client_factory=lower_factory)
        # Missing idempotency markers may still be backfilled, but a lower
        # incoming priority must never be included in the update payload.
        self.assertEqual(result["updated"], 1)
        update = next(args["task"] for name,args in clients[0].calls if name=="update_task")
        self.assertNotIn("priority", update)


if __name__ == "__main__":
    unittest.main()
