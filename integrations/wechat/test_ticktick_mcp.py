import unittest

import ticktick_mcp


class FakeClient:
    def __init__(self, token):
        self.token = token
        self.calls = []
        self.projects = [{"id": "project-review", "name": ticktick_mcp.REVIEW_PROJECT}]
        self.created_projects = []
        self.open_tasks = []
        self.completed_tasks = []
        self.details = {}
        self.created = []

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
        if name == "list_tags":
            return {"result": [{"name": ticktick_mcp.REVIEW_TAG}]}
        if name == "create_tag":
            return {"name": ticktick_mcp.REVIEW_TAG}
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
        raise AssertionError("unexpected tool: " + name)


class TickTickMcpTests(unittest.TestCase):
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
            "chatLabel": "高数课程群",
            "sentAt": "2026-11-30 18:00:00",
            "sourceMessage": "周五前提交高数作业",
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

    def test_safe_links_reject_credentials_and_secret_parameters(self):
        self.assertEqual(ticktick_mcp._safe_links([
            "https://school.example/report",
            "https://school.example/form?access_token=secret",
            "https://user:pw@school.example/private",
            "http://school.example/insecure",
        ]), ["https://school.example/report"])

    def test_creates_task_in_dedicated_review_project(self):
        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=self.factory)
        self.assertEqual(result, {"created": 1, "duplicates": 0, "total": 1})
        task = self.clients[0].created[0]
        self.assertEqual(task["title"], "提交高数作业")
        self.assertEqual(task["projectId"], "project-review")
        self.assertEqual(task["tags"], [ticktick_mcp.REVIEW_TAG])
        self.assertIn("来源群聊：高数课程群", task["content"])
        self.assertIn("消息时间：2026-11-30 18:00:00", task["content"])
        self.assertIn("周五前提交高数作业", task["content"])
        self.assertIn("【已过滤敏感参数的消息链接】", task["content"])
        self.assertIn("https://school.example/report", task["content"])
        self.assertNotIn("access_token=secret", task["content"])
        self.assertIn(ticktick_mcp._marker("stable-message-hash"), task["content"])
        self.assertEqual(task["dueDate"], "2026-12-04T23:59:00+08:00")
        self.assertIn("状态：待人工确认", task["content"])
        names = [name for name, _ in self.clients[0].calls]
        self.assertIn("list_projects", names)
        self.assertIn("filter_tasks", names)
        filter_args = next(args for name, args in self.clients[0].calls if name == "filter_tasks")
        self.assertEqual(filter_args["filter"]["status"], [0, -1])
        self.assertIn("list_completed_tasks_by_date", names)
        self.assertIn("create_task", names)
        self.assertNotIn("search", names)

    def test_creates_review_project_once_when_missing(self):
        client_holder = []

        def factory(token):
            client = FakeClient(token)
            client.projects = []
            client_holder.append(client)
            return client

        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(result["created"], 1)
        self.assertEqual(client_holder[0].created_projects, [ticktick_mcp.REVIEW_PROJECT])
        self.assertEqual(client_holder[0].created[0]["projectId"], "project-created")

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

    def test_missing_create_id_fails_closed(self):
        class BadClient(FakeClient):
            def call(self, name, args):
                if name == "create_task":
                    return {}
                return super().call(name, args)

        with self.assertRaises(ticktick_mcp.TickTickError):
            ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=BadClient)


if __name__ == "__main__":
    unittest.main()
