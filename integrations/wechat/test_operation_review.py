import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from datetime import datetime
from xml.sax.saxutils import escape

import collector as bridge
import message_enrichment as enrichment
import ticktick_mcp as tick
from test_ticktick_mcp import FakeClient


class OperationReviewTests(unittest.TestCase):
    def setUp(self):
        self.stamp = int(datetime(2026, 12, 1, 20, 0, tzinfo=bridge.CHINA).timestamp())

    def test_media_quote_keeps_reply_and_drops_machine_metadata(self):
        raw = '<msg><img aeskey="00000000000000000000000000000000" md5="synthetic"/></msg>'
        xml = ('<msg><appmsg><title>请按时签到</title><type>57</type><refermsg>'
               '<type>3</type><content>' + escape(raw) + '</content>'
               '</refermsg></appmsg></msg>')
        parsed = enrichment.parse_app_message(xml, 49, self.stamp)
        self.assertEqual(parsed['quotedText'], '')
        self.assertEqual(parsed['quotedMedia'], '图片')
        self.assertEqual(parsed['title'], '请按时签到')
        self.assertNotIn('aeskey', bridge.redact_message('请按时签到 ↳ ' + raw))
        markdown = tick._format_markdown_content({'sourceMessages': ['请按时签到 ↳ ' + raw]}, '')
        self.assertIn('请按时签到', markdown)
        self.assertNotIn('aeskey', markdown)

    def test_date_plus_clock_wins_over_eligibility_or_event_context(self):
        notice = '申报条件：12月31日为在读学生。请于2026年12月6日18:00前提交；颁奖活动时间为12月15日。'
        expected = {'precision': 'date', 'date': '2026-12-06', 'time': '18:00'}
        self.assertEqual(bridge.due_date(notice, self.stamp), expected)
        self.assertEqual(tick._due_date(expected), '2026-12-06T18:00:00+08:00')
        self.assertEqual(bridge.due_date('12.3（本周四）上午十点召开本月团日活动', self.stamp),
                         {'precision': 'date', 'date': '2026-12-03', 'time': '10:00'})
        self.assertEqual(bridge.due_date('报名截止时间：周四晚上9:00，活动时间周五19:30', self.stamp),
                         {'precision': 'date', 'date': '2026-12-03', 'time': '21:00'})

    def test_role_only_and_exclusion_only_keep_unrelated_columns(self):
        role = {'ownRoles': ['寝室长'], 'excludePhrases': ['拟推荐人选的公示通知']}
        self.assertEqual(bridge.evaluate_scope('提交课程报告', role)[0], 'not_configured')
        self.assertEqual(bridge.evaluate_scope('拟推荐人选的公示通知', role)[0], 'out_of_scope')
        self.assertEqual(bridge._candidate_priority('', '请寝室长汇报在寝情况', role)[0], 5)
        self.assertEqual(bridge.classify('请各寝室长22:00前上报在寝人数', self.stamp, {'scope': role})['kind'], 'activity')
        self.assertIsNone(bridge.classify('寝室长已上报在寝人数', self.stamp, {'scope': role}))

    def test_announcement_rules_use_action_and_keep_conditional_homework(self):
        self.assertIsNone(bridge.classify('优秀志愿者拟推荐人选的公示通知，材料已提交。', self.stamp))
        self.assertEqual(bridge.classify('现对升旗仪式演讲进行征稿，投稿时间12月6日中午12:00。', self.stamp)['kind'], 'activity')
        self.assertEqual(bridge.classify('朋辈课堂开始报名，报名截止时间周四晚上9:00，内容为期末考试重难点。', self.stamp)['kind'], 'signup')
        practice = bridge.classify('从今天开始，每周会布置一两套练习题，请各位同学在规定时间内完成', self.stamp)
        self.assertTrue(practice['manualReview'])
        self.assertEqual(tick._column_for_record(practice), '待确认')

    def test_ticktick_creates_timed_task(self):
        client = FakeClient('x' * 32)
        record = {'messageKey': 'test-message', 'title': '提交材料', 'kind': 'homework',
                  'deadline': {'precision': 'date', 'date': '2026-12-06', 'time': '18:00'}}
        result = tick.sync_records('x' * 32, [record], client_factory=lambda token: client)
        self.assertEqual(result['created'], 1)
        self.assertFalse(client.created[0]['isAllDay'])
        self.assertEqual(client.created[0]['dueDate'], '2026-12-06T18:00:00+08:00')

    def test_ambiguous_task_can_be_deferred_while_another_is_written(self):
        client = FakeClient('x' * 32)
        first = {'candidateKey': 'ambiguous', 'messageKey': 'first', 'title': '核对一项'}
        normal = {'candidateKey': 'clear', 'messageKey': 'second', 'title': '新任务'}
        error_type = getattr(tick, 'AmbiguousMatch', tick.TickTickError)
        with patch.object(tick, '_find_existing_task', side_effect=[error_type('重名待核对'), None]):
            result = tick.sync_records('x' * 32, [first, normal],
                client_factory=lambda token: client, defer_ambiguous=True)
        self.assertEqual(result['created'], 1)
        self.assertEqual(result['deferred'], {'ambiguous': '重名待核对'})
        self.assertEqual(client.created[0]['title'], '新任务')

    def test_queue_is_saved_before_the_cursor_and_retried_only_on_request(self):
        record = {'candidateKey': 'exam', 'messageKey': 'msg', 'chatKey': 'group', 'title': '打印准考证'}
        with TemporaryDirectory() as directory:
            queue_path = Path(directory) / 'review.json'
            state_path = Path(directory) / 'state.json'
            config = {'chats':['课程群']}
            class FakeWrite:
                calls = []
                saved = []
                def sync(inner, token, records, *, defer_ambiguous):
                    inner.calls.append(list(records))
                    self.assertTrue(defer_ambiguous)
                    return {'created':0, 'updated':0, 'duplicates':0, 'total':len(records),
                            **({'deferred':{'exam':'重名待核对'}} if len(inner.calls)==1 else {})}
                def save(inner, path, value):
                    inner.saved.append(path)
                    original_save(path,value)
            stub = FakeWrite()
            original_save = bridge.save_json
            with (
                patch.object(bridge, 'REVIEW_QUEUE', queue_path),
                patch.object(bridge, 'STATE', state_path),
                patch.object(bridge, 'sealed', side_effect=lambda raw: raw.hex()),
                patch.object(bridge, 'opened', side_effect=bytes.fromhex),
                patch.object(bridge, 'save_json', side_effect=stub.save),
                patch.object(bridge, 'ticktick_token', return_value='x' * 32),
                patch.object(tick, 'sync_records', side_effect=stub.sync),
            ):
                bridge.sync_to_ticktick(config, [record], {'课程群':1}, active_chat_keys={'group'})
                self.assertEqual(stub.saved, [queue_path,state_path])
                self.assertNotIn('打印准考证', queue_path.read_text(encoding='utf-8'))
                bridge.sync_to_ticktick(config, [], {'课程群':1}, active_chat_keys={'group'})
                self.assertEqual(len(stub.calls), 1)
                bridge.sync_to_ticktick(config, [], {'课程群':1}, active_chat_keys={'elsewhere'}, retry_review=True)
                self.assertEqual(len(stub.calls), 1)
                self.assertEqual(len(bridge.read_review_queue()), 1)
                bridge.sync_to_ticktick(config, [], {'课程群':1}, active_chat_keys={'group'}, retry_review=True)
                self.assertEqual(stub.calls[-1], [record])
                self.assertEqual(bridge.read_review_queue(), {})


    def test_explicit_and_changed_deadlines_win_over_other_event_times(self):
        cases=[
            ("报名截至12月6日；参加活动时间为12月15日晚上9点。",
             {"precision":"date","date":"2026-12-06"}),
            ("报名截止日期：下周；活动时间为12月15日晚上9点。",
             {"precision":"ambiguous","expression":"下周"}),
            ("提交截止时间由12月6日18点改到12月7日19点，活动定在12月15日20点。",
             {"precision":"date","date":"2026-12-07","time":"19:00"}),
            ("12月6日22点123号",
             {"precision":"date","date":"2026-12-06"}),
        ]
        for text,expected in cases:
            with self.subTest(text=text):
                self.assertEqual(bridge.due_date(text,self.stamp),expected)

    def test_review_resolution_requires_an_unambiguous_local_key(self):
        a={"candidateKey":"a"*43,"title":"先核对"}
        b={"candidateKey":"b"*43,"title":"保留"}
        pending={r["candidateKey"]:{"record":r,"reason":"待核对"} for r in (a,b)}
        with (patch.object(bridge,"read_review_queue",return_value=pending),
              patch.object(bridge,"save_review_queue") as save):
            with self.assertRaises(bridge.BridgeError):
                bridge.resolve_review_item("a")
            save.assert_not_called()
            bridge.resolve_review_item("a"*12)
            save.assert_called_once_with({"b"*43:pending["b"*43]})

if __name__ == '__main__':
    unittest.main()