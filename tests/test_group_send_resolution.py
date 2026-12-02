"""Group UI targets must come from the group's own contact, never a member."""
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from bridge_ast import load_function
from test_care_target_name import env_with


class GroupSendResolutionTests(unittest.TestCase):
    def environment(self, contact_name='', group_name=''):
        env = env_with()
        env.update(db=SimpleNamespace(get_nickname=Mock(return_value=contact_name),
                                      group_id_to_name=Mock(return_value=group_name),
                                      get_groups=Mock(return_value=[]),
                                      search_contact=Mock(return_value=[]),
                                      get_group_members=Mock(return_value=[])),
                   name_cache={}, alias_cache={}, sessions={}, me='self-test')
        load_function('display_name', env)
        load_function('aliases_for', env)
        return env

    @staticmethod
    def group(username='12345@chatroom', members=('小林', '小雨'), name=''):
        roster = [{'username': 'self-test', 'nick_name': '鲸鲸'}]
        roster.extend({'username': f'fixture-peer-{index}', 'nick_name': nickname}
                      for index, nickname in enumerate(members))
        return {'username': username, 'name': name or username, 'members': roster}

    def test_default_group_resolves_to_full_member_title(self):
        env = self.environment()
        group = self.group()
        env['db'].get_groups.return_value = [group]
        self.assertEqual(env['ui_chat_name'](group['username'], group['username']), '小林、小雨')
        self.assertNotIn(group['username'], env['name_cache'])

    def test_default_group_does_not_use_a_single_member_or_an_incomplete_title(self):
        env = self.environment()
        for members in (('小林',), ('小林', '', '小雨')):
            with self.subTest(members=members):
                group = self.group(members=members)
                env['db'].get_groups.return_value = [group]
                self.assertEqual(env['ui_chat_name'](group['username']), '')

    def test_verified_default_title_does_not_pick_up_a_partial_alias(self):
        env = self.environment(group_name='12345@chatroom')
        group = self.group(members=('小林', '小雨', '小文'))
        env['db'].get_groups.return_value = [group]
        env['db'].get_group_members.return_value = group['members'][:-1]
        title = env['ui_chat_name'](group['username'])
        self.assertEqual(env['aliases_for'](group['username'], title), ['小林、小雨、小文'])
        env['db'].get_group_members.assert_not_called()

    def test_default_group_rejects_groups_with_the_same_displayed_member_names(self):
        env = self.environment()
        first = self.group()
        second = self.group('67890@chatroom', ('小雨', '小林'))
        env['db'].get_groups.return_value = [first, second]
        self.assertEqual(env['ui_chat_name'](first['username']), '')

    def test_default_group_rejects_a_contact_with_the_same_display_name(self):
        env = self.environment()
        group = self.group()
        env['db'].get_groups.return_value = [group]
        env['db'].search_contact.return_value = [{'username': 'fixture-peer', 'remark': '小林、小雨'}]
        self.assertEqual(env['ui_chat_name'](group['username']), '')

    def test_group_with_only_local_remark_is_a_searchable_target(self):
        env = self.environment(contact_name='本地群备注', group_name='12345@chatroom')
        self.assertEqual(env['ui_chat_name']('12345@chatroom', '12345@chatroom'), '本地群备注')
        self.assertIn('本地群备注', env['aliases_for']('12345@chatroom', '本地群备注'))
        env['db'].get_nickname.assert_called_with('12345@chatroom')

    def test_last_group_sender_is_never_used_as_group_title(self):
        env = self.environment()
        env['sessions']['12345@chatroom'] = {'last_sender': '某位群友'}
        self.assertEqual(env['ui_chat_name']('12345@chatroom', ''), '')
        self.assertNotIn('12345@chatroom', env['name_cache'])

    def test_empty_alias_lookup_is_retried_when_contact_snapshot_catches_up(self):
        env = self.environment()
        self.assertEqual(env['aliases_for']('12345@chatroom'), [])
        env['db'].group_id_to_name.return_value = '后来读取到的群名'
        self.assertEqual(env['aliases_for']('12345@chatroom'), ['后来读取到的群名'])

    def test_unavailable_contact_api_can_use_exact_group_name(self):
        env = self.environment(group_name='测试群')
        env['db'].get_nickname.side_effect = RuntimeError('mock contact snapshot unavailable')
        self.assertEqual(env['ui_chat_name']('12345@chatroom'), '测试群')

    def test_blank_contact_remark_does_not_hide_canonical_group_name(self):
        env = self.environment(contact_name=' \u3000 ', group_name=' 测试群 ')
        self.assertEqual(env['ui_chat_name']('12345@chatroom', '12345@chatroom'), '测试群')
        env['db'].group_id_to_name.assert_called_once_with('12345@chatroom')

    def test_missing_group_name_is_retried_after_named_contact_becomes_available(self):
        env = self.environment(contact_name=' ', group_name='  ')
        self.assertEqual(env['ui_chat_name']('12345@chatroom'), '')
        self.assertEqual(env['name_cache'], {})
        env['db'].get_nickname.return_value = '真实群备注'
        self.assertEqual(env['ui_chat_name']('12345@chatroom'), '真实群备注')

    def test_internal_id_is_never_cached_as_a_group_name(self):
        env = self.environment(contact_name='12345@chatroom', group_name='12345@chatroom')
        self.assertEqual(env['ui_chat_name']('12345@chatroom'), '')
        self.assertEqual(env['name_cache'], {})


if __name__ == '__main__':
    unittest.main()
