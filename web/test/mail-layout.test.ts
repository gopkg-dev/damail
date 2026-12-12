import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mailRowId, mailSelection, selectMail } from '../src/lib/mailLayout.ts';

test('同一会话的两封信有独立的选择和操作目标', () => {
  const rows = [101, 102].map((latestMessageId) => ({ threadId: 'same', latestMessageId }));
  assert.deepEqual(rows.map((row) => mailRowId(row, 'list')), ['101', '102']);
  assert.deepEqual(rows.map((row) => mailRowId(row, 'thread')), ['same', 'same']);
});

test('单封邮件链接、整会话链接和返回列表都保留邮箱及搜索筛选', () => {
  const initial = new URLSearchParams('account=8&folder=19&q=hello&filter=unread');
  const single = selectMail(initial, 'same', 101);
  assert.deepEqual(mailSelection(single, 'thread', false), { layout: 'list', threadId: 'same', messageId: 101, selected: '101' });
  const thread = selectMail(single, 'same');
  assert.equal(thread.has('message'), false);
  assert.equal(mailSelection(thread, 'list', false).layout, 'thread');
  assert.equal(selectMail(single).toString(), initial.toString());
  assert.equal(mailSelection(selectMail(thread), 'list', false).layout, 'list');
  assert.equal(mailSelection(initial, 'thread', false).layout, 'thread');
});

test('等回复和 AI 搜索保留原有会话阅读方式，不改变普通列表的偏好', () => {
  const params = new URLSearchParams('view=waiting');
  assert.equal(mailSelection(params, 'list', true).layout, 'thread');
  assert.equal(mailSelection(params, 'list', false).layout, 'list');
});

test('损坏的单封链接不会打开整个会话', () => {
  for (const id of ['', '0', 'NaN', '-3', '9007199254740993']) {
    const params = new URLSearchParams({ thread: 'same', message: id });
    assert.equal(mailSelection(params, 'list', false).threadId, null);
  }
});
