"""插件来源提醒在桥接执行前和发送锁内的撤权回归。"""

import importlib.util
from pathlib import Path
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / 'bridge') not in sys.path:
    sys.path.insert(0, str(ROOT / 'bridge'))
spec = importlib.util.spec_from_file_location('reminder_watch', ROOT / 'bridge/reminder_watch.py')
rw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rw)


class Response:
    status_code = 200

    def __init__(self, body):
        self.body = body

    def json(self):
        return self.body


def plugin_item(**overrides):
    return {
        'id': 'plugin-reminder',
        'wxid': 'fixture-room',
        'name': 'fixture-chat',
        'text': 'fixture reminder',
        'chatType': 'private',
        'pluginId': 'demo-plugin',
        'pluginHash': 'a' * 64,
        'pluginEpoch': '11111111-1111-4111-8111-111111111111',
        'pluginAuthRevision': 'b' * 64,
        'pluginCall': 'reminders.create@1',
        'pluginCalls': ['reminders.create@1'],
        **overrides,
    }


class PluginReminderAuthorizationTests(unittest.TestCase):
    def start(self, item, *, permission=None, send_text=None, send_at=None):
        http = SimpleNamespace(get=Mock(), post=Mock())
        http.get.return_value = Response({'ok': True, 'items': [item], 'nextDueAt': 0})
        permission_calls = []
        acks = []

        def post(url, **kwargs):
            if url.endswith('/api/reminders/permission'):
                permission_calls.append(kwargs['json'])
                if callable(permission):
                    return Response({'ok': permission()})
                return Response({'ok': bool(permission)})
            acks.append(kwargs['json'])
            return Response({'ok': True})

        http.post.side_effect = post
        with patch.object(rw.threading, 'Thread'):
            runner = rw.start_reminder_watch(
                http=http,
                base='http://fixture.invalid',
                token='fixture-token',
                send_text=send_text or Mock(return_value=True),
                send_at=send_at or Mock(return_value=True),
                send_voice=Mock(return_value=True),
                log=Mock(),
            )
        return runner, permission_calls, acks

    def test_plugin_owned_ordinary_kind_checks_permission_before_send(self):
        send_text = Mock(return_value=True)
        runner, permission_calls, acks = self.start(plugin_item(), permission=False, send_text=send_text)
        self.assertEqual(runner.step()[0], 0)
        send_text.assert_not_called()
        self.assertEqual(permission_calls, [{'id': 'plugin-reminder'}])
        self.assertFalse(acks[0]['ok'])

    def test_text_and_at_use_operation_cancelled_for_lock_time_revoke(self):
        from send_attempt import operation_for_call

        for chat_type, member in (('private', ''), ('group', 'FixtureMember')):
            with self.subTest(chat_type=chat_type):
                permission_results = iter([True, False])
                observed = []

                def send_text(text, name, wxid):
                    observed.append(('text', operation_for_call().can_continue()))
                    return False

                def send_at(member_name, text, name, wxid):
                    observed.append(('at', operation_for_call().can_continue()))
                    return False

                runner, permission_calls, _acks = self.start(
                    plugin_item(chatType=chat_type, atName=member),
                    permission=lambda: next(permission_results),
                    send_text=send_text,
                    send_at=send_at,
                )
                self.assertEqual(runner.step()[0], 0)
                self.assertEqual(observed, [('at' if chat_type == 'group' else 'text', False)])
                self.assertEqual(len(permission_calls), 2)

    def test_operation_cancelled_blocks_real_sender_without_keyword(self):
        from send_attempt import operation_for_call

        permission_results = iter([True, False])
        observed = []

        def send_text(text, name, wxid):
            observed.append(operation_for_call().can_continue())
            return False

        runner, permission_calls, acks = self.start(
            plugin_item(),
            permission=lambda: next(permission_results),
            send_text=send_text,
        )
        self.assertEqual(runner.step()[0], 0)
        self.assertEqual(observed, [False], '真实无 cancelled 签名也必须走 operation.cancelled')
        self.assertEqual(len(permission_calls), 2)
        self.assertFalse(acks[0]['ok'])

    def test_plain_bool_sender_without_cancelled_keyword_stays_compatible(self):
        calls = []

        def send_text(text, name, wxid):
            calls.append((text, name, wxid))
            return True

        runner, permission_calls, acks = self.start(plugin_item(), permission=True, send_text=send_text)
        self.assertEqual(runner.step()[0], 1)
        self.assertEqual(calls, [('fixture reminder', 'fixture-chat', 'fixture-room')])
        self.assertEqual(permission_calls, [{'id': 'plugin-reminder'}])
        self.assertTrue(acks[0]['ok'])


if __name__ == '__main__':
    unittest.main()
