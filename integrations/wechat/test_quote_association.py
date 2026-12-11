import unittest
from datetime import datetime

import collector as bridge
import message_enrichment as enrichment
import ticktick_mcp as tick
from test_ticktick_mcp import FakeClient


class QuoteAssociationTests(unittest.TestCase):
    def setUp(self):
        self.original_ts = int(datetime(2026, 12, 1, 18, 16, 31, tzinfo=bridge.CHINA).timestamp())
        self.reply_ts = self.original_ts + 2 * 86400
        self.chat = "通知群"
        self.original = "同学们请报名参加公益课，并于12月17日前提交学习证明"
        self.reply = "该活动最少需要四天，请同学们抓紧时间完成"
        self.sender = "通知发布者"

    def candidate(self, source=True):
        reply = {"shard":"db","localId":22,"sentTs":self.reply_ts,"kind":"text","text":self.reply,
                 "senderName":self.sender,"senderIdentity":"author","quotedMedia":"图片",
                 "quotedSentTs":self.original_ts + 17,
                 "quotedLookup":True}
        if source:
            reply["quotedAnchor"] = {"sourceKey":"verified-original-key","text":self.original,
                "sentTs":self.original_ts,"senderName":self.sender}
        cfg={"chats":[self.chat]}
        rows, _, _ = bridge.extract_groups(cfg, b"test-secret", {}, reader=lambda chat,cutoff:[reply],
                                           now_ts=self.reply_ts+1)
        self.assertEqual(len(rows),1)
        return rows[0]

    def test_reference_id_is_retained_for_lookup_without_media_xml(self):
        xml = ('<msg><appmsg><title>请抓紧完成</title><type>57</type><refermsg>'
               '<svrid>17876543210123</svrid><type>3</type><content>'
               '&lt;img aeskey="synthetic"/&gt;</content></refermsg></appmsg></msg>')
        row=enrichment.parse_app_message(xml,49,self.reply_ts)
        self.assertEqual(row.get("quotedServerId"),17876543210123)
        self.assertEqual(row.get("quotedMedia"),"图片")
        self.assertNotIn("aeskey",str(row))

    def test_late_image_reply_uses_actual_notice_and_shows_both_messages(self):
        record=self.candidate()
        self.assertTrue(record.get("quotedFollowup"))
        self.assertIn("公益课",record["title"])
        self.assertIn("verified-original-key",record["sourceMessageKeys"])
        self.assertEqual(record["quoteReferences"][0]["quotedAt"],"2026-12-01 18:16:48")
        markdown=tick._format_markdown_content(record,"")
        self.assertIn("原通知",markdown)
        self.assertIn("最少需要四天",markdown)

    def test_original_task_selected_ahead_of_detached_reply_task(self):
        record=self.candidate()
        client=FakeClient("x"*32)
        original_content="来源：通知群 · 通知发布者 · 2026-12-01 18:16:31\n内容："+self.original
        detached_content="来源：通知群 · 通知发布者 · "+record["sentAt"]+"\n内容："+self.reply
        client.open_tasks=[
            {"id":"detached","title":self.reply,"projectId":"project-review","status":0,"content":detached_content},
            {"id":"original","title":"完成公益课并提交证明","projectId":"project-review","status":0,
             "content":original_content,"dueDate":"2026-12-16T23:59:00+08:00"},
        ]
        done=tick.sync_records("x"*32,[record],client_factory=lambda token:client)
        self.assertEqual(done["created"],0)
        self.assertEqual(done["updated"],1)
        change=client.updated[0]
        self.assertEqual(change["task_id"],"original")
        self.assertIn(self.reply,change["task"]["content"])
        self.assertNotIn("dueDate",change["task"])

    def test_unresolved_generic_media_reply_goes_to_local_review(self):
        record=self.candidate(source=False)
        client=FakeClient("x"*32)
        result=tick.sync_records("x"*32,[record],client_factory=lambda token:client,defer_ambiguous=True)
        self.assertIn(record["candidateKey"],result.get("deferred",{}))
        self.assertEqual(result["created"],0)

    def test_generic_media_reminders_are_queued_even_without_a_server_id(self):
        config={"chats":[self.chat]}
        for text,has_id in [("请记得按时提交",False),("没有交的抓紧",True)]:
            row={"shard":"db","localId":22,"sentTs":self.reply_ts,"kind":"text",
                 "text":text,"quotedMedia":"图片","quotedLookup":has_id}
            with self.subTest(text=text):
                pending,_,_=bridge.extract_groups(config,b"x"*32,{},reader=lambda chat,cutoff:[row])
                self.assertEqual(len(pending),1)
                self.assertTrue(pending[0].get("unresolvedQuote"))

    def test_short_exact_source_matches_existing_task_without_internal_marker(self):
        record=self.candidate()
        record["title"]="提交课程作业"
        record["quoteReferences"][0]["text"]="提交课程作业"
        client=FakeClient("x"*32)
        client.open_tasks=[{"id":"original","title":"提交课程作业","projectId":"project-review","status":0,
             "content":"来源：通知群 · 通知发布者 · 2026-12-01 18:16:31\n内容：提交课程作业"}]
        result=tick.sync_records("x"*32,[record],client_factory=lambda token:client)
        self.assertEqual(result["created"],0)
        self.assertEqual(result["updated"],1)

    def test_inferred_media_notice_updates_only_confirmed_original_content(self):
        record=self.candidate()
        record["quoteReferences"][0]["inferred"]=True
        record["priority"]=5
        record["action"]="reschedule"
        record["deadline"]={"precision":"date","date":"2026-12-20","time":"19:00"}
        client=FakeClient("x"*32)
        result=tick.sync_records("x"*32,[record],client_factory=lambda token:client,defer_ambiguous=True)
        self.assertEqual(result["created"],0)
        self.assertIn(record["candidateKey"],result["deferred"])
        source="来源：通知群 · 通知发布者 · 2026-12-01 18:16:31\n内容："+self.original
        client.open_tasks=[{"id":"original","title":"公益课学习证明","projectId":"project-review","status":0,
             "columnId":"column-exam","dueDate":"2026-12-17T23:59:00+08:00","content":source}]
        report=tick.sync_records("x"*32,[record],client_factory=lambda token:client,defer_ambiguous=True)
        self.assertEqual(report["updated"],1)
        update=client.updated[0]["task"]
        self.assertEqual(set(update),{"id","projectId","content"})
        self.assertIn(self.reply,update["content"])

    def test_a_later_related_event_is_not_a_deadline_change(self):
        reply={"shard":"db","localId":22,"sentTs":self.reply_ts,"kind":"text",
               "text":"提醒：请按时提交。12月15日晚上7点召开讲评会。",
               "quotedText":"请同学们于12月6日晚上8点前完成课程作业，提交至课程平台",
               "quotedSentTs":self.original_ts}
        rows,_,_=bridge.extract_groups({"chats":[self.chat]},b"x"*32,{},
                                       reader=lambda chat,cutoff:[reply])
        self.assertEqual(rows[0]["action"],"create")
        self.assertEqual(rows[0]["deadline"],{"precision":"date","date":"2026-12-06","time":"20:00"})

    def test_media_cdn_url_is_never_published_as_a_task_link(self):
        text=('请提交课程作业 https://example.org/assignment ↳ '
              '<img cdnurl="https://media.example.org/synthetic-image" aeskey="synthetic"/>')
        task=bridge.classify(text,self.reply_ts)
        self.assertEqual(task["links"],["https://example.org/assignment"])
        body=tick._format_markdown_content(task,"")
        self.assertNotIn("media.example.org",body)

if __name__=="__main__":
    unittest.main()