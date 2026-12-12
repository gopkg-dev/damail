import assert from 'node:assert/strict';
import { test } from 'node:test';
import { menuActionAllowed, permits, permitsAll } from '../src/lib/mailboxPermissions.ts';
const accounts = [{ id: 1 }, { id: 2, permissions: ['read'] }, { id: 3, permissions: ['read', 'draft'] }] as const;
const list = [accounts[0], { id: 2, permissions: [...accounts[1].permissions] }, { id: 3, permissions: [...accounts[2].permissions] }];

test('受托草稿可以回复，不能直接发送或改动邮件状态', () => {
  assert.ok(menuActionAllowed('reply', list, [3]));
  assert.ok(!permits(list[2], 'send'));
  assert.ok(!menuActionAllowed('delete', list, [3]));
  assert.ok(menuActionAllowed('raw', list, [2]));
  assert.ok(!menuActionAllowed('reply', list, [2]));
});

test('批量操作逐个检查邮箱，未加载和混合权限都默认拒绝', () => {
  assert.ok(permitsAll(list, [1], 'send'));
  assert.ok(!permitsAll(undefined, [1], 'organize'));
  assert.ok(!permitsAll(list, [], 'organize'));
  assert.ok(!permitsAll(list, [1, 2], 'organize'));
  assert.ok(!menuActionAllowed('labels', list, [1, 9]));
});
