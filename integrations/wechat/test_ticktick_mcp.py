import unittest

import ticktick_mcp


class FakeClient:
    def __init__(self, token):
        self.token = token
        self.calls = []
        self.open_tasks = []
        self.completed_tasks = []
        self.search_results = {}
        self.details = {}
        self.created = []

    def connect(self):
        return self

    def call(self, name, args):
        self.calls.append((name, args))
        if name == "list_tags":
            return {"result": [{"name": ticktick_mcp.REVIEW_TAG}]}
        if name == "create_tag":
            return {"name": ticktick_mcp.REVIEW_TAG}
        if name == "filter_tasks":
            return {"result": list(self.open_tasks)}
        if name == "list_completed_tasks_by_date":
            return {"result": list(self.completed_tasks)}
        if name == "search":
            return {"result": list(self.search_results.get(args["query"], []))}
        if name == "get_task_by_id":
            return self.details.get(args["task_id"], {})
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
            "sentAt": "2026-11-30T10:00:00Z",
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

    def test_creates_task_with_source_and_review_tag(self):
        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=self.factory)
        self.assertEqual(result, {"created": 1, "duplicates": 0, "total": 1})
        task = self.clients[0].created[0]
        self.assertEqual(task["title"], "提交高数作业")
        self.assertEqual(task["tags"], [ticktick_mcp.REVIEW_TAG])
        self.assertIn("来源群聊：高数课程群", task["content"])
        self.assertIn("周五前提交高数作业", task["content"])
        self.assertIn("【已过滤敏感参数的消息链接】", task["content"])
        self.assertIn("https://school.example/report", task["content"])
        self.assertNotIn("access_token=secret", task["content"])
        self.assertIn(ticktick_mcp._marker("stable-message-hash"), task["content"])
        self.assertEqual(task["dueDate"], "2026-12-04T23:59:00+08:00")
        names = [name for name, _ in self.clients[0].calls]
        self.assertIn("filter_tasks", names)
        self.assertIn("list_completed_tasks_by_date", names)
        self.assertIn("search", names)
        self.assertIn("create_task", names)

    def test_duplicate_in_active_or_completed_task_is_not_created(self):
        marker = ticktick_mcp._marker(self.record["messageKey"])
        for bucket in ("open_tasks", "completed_tasks"):
            with self.subTest(bucket=bucket):
                client_holder = []

                def factory(token):
                    client = FakeClient(token)
                    setattr(client, bucket, [{"id": "existing", "content": "原消息 " + marker}])
                    client_holder.append(client)
                    return client

                result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
                self.assertEqual(result["created"], 0)
                self.assertEqual(result["duplicates"], 1)
                self.assertEqual(client_holder[0].created, [])

    def test_duplicate_found_by_search_is_expanded_and_verified(self):
        marker = ticktick_mcp._marker(self.record["messageKey"])

        def factory(token):
            client = FakeClient(token)
            client.search_results[marker] = [{"id": "existing"}]
            client.details["existing"] = {"id": "existing", "content": "metadata " + marker}
            return client

        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(result["created"], 0)

    def test_similar_title_without_source_marker_is_not_suppressed(self):
        def factory(token):
            client = FakeClient(token)
            client.search_results[self.record["title"]] = [{"id": "other"}]
            client.details["other"] = {"id": "other", "title": self.record["title"], "content": "different assignment"}
            return client

        result = ticktick_mcp.sync_records("x" * 32, [self.record], client_factory=factory)
        self.assertEqual(result["created"], 1)
        self.assertEqual(result["duplicates"], 0)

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
