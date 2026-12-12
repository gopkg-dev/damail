import { MemberIdentities, useMemberIdentities } from '../../components/SsoIdentities';
import { MoreOutlined, PlusOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Dropdown, Form, Input, Modal, Radio, Select, Spin, Table, Tag, Tooltip, Typography } from 'antd';
import { useState } from 'react';
import { ApiError, createUser, deleteUser, listMemberAccounts, listUsers, transferAccount, resetUserPassword, setUserBreakGlass, updateUser, type AdminUser, type UserRole } from '../../api';
import { SettingsPage } from '../../components/SettingsPage';
import { TableFill } from '../../components/TableFill';
import { t } from '../../i18n';
import { fullDate } from '../../lib/format';

const USERS_KEY = ['admin-users'];
const userActions = ['role', 'status', 'password', 'transfer', 'delete', 'protection'] as const;
type UserAction = (typeof userActions)[number];
type MailboxAction = { kind: 'transfer'; user: AdminUser } | { kind: 'delete'; user: AdminUser };
type MemberAction = { kind: 'create' } | { kind: Exclude<UserAction, MailboxAction['kind']>; user: AdminUser };
type Action = MemberAction | MailboxAction;
type FormValues = { username: string; password: string; role: UserRole; currentPassword: string };

function actionError(error: unknown, kind: Action['kind']) {
  if (error instanceof ApiError) {
    if (error.code === 'break_glass_protected') return t.members.breakGlassProtected;
    if (error.code === 'break_glass_self_required') return t.members.breakGlassSelfRequired;
    if (error.code === 'break_glass_admin_required') return t.members.breakGlassAdminRequired;
    if (error.code === 'break_glass_password_required') return t.members.breakGlassPasswordRequired;
    if (error.code === 'member_has_accounts' || error.code === 'account_not_found') return t.members.accountsChanged;
    if (error.code === 'source_member_active') return t.members.disableBeforeTransfer;
    if (error.code === 'target_user_not_found' || error.code === 'target_user_disabled') return t.members.targetUnavailable;
    if (error.code === 'account_sending') return t.members.sending;
    if (error.code === 'same_owner') return t.members.sameOwner;
    if (error.code === 'last_admin') return t.members.lastAdmin;
    if (error.code === 'cannot_modify_self') return t.members.cannotModifySelf;
    if (error.code === 'password_login_disabled') return t.members.passwordLoginDisabled;
    if (kind === 'create' && error.status === 409) return t.members.usernameTaken;
  }
  return error instanceof Error ? error.message : t.common.operationFailed;
}

function MemberDialog({ action, close }: { action: MemberAction; close: () => void }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [form] = Form.useForm<FormValues>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const role = Form.useWatch('role', form);
  const user = action.kind === 'create' ? null : action.user;
  const m = t.members;
  const c = t.common;
  const title = action.kind === 'create'
    ? m.add
    : {
        role: m.changeRoleFor(action.user.username),
        status: m.confirmStatus(action.user.username, action.user.disabled),
        password: m.resetPasswordFor(action.user.username),
        protection: action.user.breakGlass ? m.unprotect : m.protect,
      }[action.kind];
  const statusAction = user?.disabled ? c.enable : c.disable;

  const submit = async (values: FormValues) => {
    if (saving) return;
    setSaving(true);
    setError(undefined);
    try {
      switch (action.kind) {
        case 'create':
          await createUser({ username: values.username.trim(), password: values.password, role: values.role });
          break;
        case 'role':
          await updateUser(action.user.id, { role: values.role });
          break;
        case 'status':
          await updateUser(action.user.id, { disabled: !action.user.disabled });
          break;
        case 'password':
          await resetUserPassword(action.user.id, values.password);
          break;
        case 'protection':
          await setUserBreakGlass(action.user.id, !action.user.breakGlass, values.currentPassword);
          break;
      }
      message.success(c.saved);
      await Promise.all([
        qc.invalidateQueries({ queryKey: USERS_KEY }),
        qc.invalidateQueries({ queryKey: ['auth'] }),
      ]);
      close();
    } catch (e) {
      setError(actionError(e, action.kind));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      title={title}
      onOk={() => form.submit()}
      onCancel={() => { if (!saving) close(); }}
      confirmLoading={saving}
      cancelButtonProps={{ disabled: saving }}
      okText={action.kind === 'status' ? statusAction : action.kind === 'password' ? m.resetPassword : c.save}
      okButtonProps={{ disabled: action.kind === 'role' && role === user?.role }}
    >
      <Form
        form={form}
        layout="vertical"
        style={{ marginTop: 16 }}
        initialValues={{ role: user?.role ?? 'member' }}
        onFinish={submit}
        disabled={saving}
      >
        {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}
        {action.kind === 'create' && (
          <Form.Item name="username" label={m.username} rules={[{ required: true, whitespace: true, message: m.usernameRequired }]}>
            <Input autoComplete="off" />
          </Form.Item>
        )}
        {action.kind === 'protection' && <>
          <Typography.Paragraph>{user?.breakGlass ? m.unprotectWarning : m.protectWarning}</Typography.Paragraph>
          <Form.Item name="currentPassword" label={t.auth.currentPassword} rules={[{ required: true, message: t.auth.passwordRequired }, { max: 200 }]}>
            <Input.Password autoComplete="current-password" />
          </Form.Item>
        </>}
        {action.kind === 'password' && <Alert type="warning" showIcon title={m.resetPasswordWarning} style={{ marginBottom: 16 }} />}
        {(action.kind === 'create' || action.kind === 'password') && (
          <Form.Item
            name="password"
            label={action.kind === 'create' ? m.initialPassword : t.auth.temporaryPassword}
            rules={[{ required: true, message: t.auth.passwordRequired }, { min: 8, message: t.auth.passwordMin }, { max: 200 }]}
          >
            <Input.Password autoComplete="new-password" />
          </Form.Item>
        )}
        {(action.kind === 'create' || action.kind === 'role') && (
          <Form.Item name="role" label={m.role}>
            <Select options={[
              { value: 'member', label: m.roles.member },
              { value: 'admin', label: m.roles.admin },
            ]} />
          </Form.Item>
        )}
        {action.kind === 'status' && !action.user.disabled && <Typography.Paragraph>{m.disableWarning}</Typography.Paragraph>}
      </Form>
    </Modal>
  );
}

function MailboxDialog({ action, users, close }: { action: MailboxAction; users: AdminUser[]; close: () => void }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const { user, kind } = action;
  const canTransfer = users.some((u) => u.id === user.id && u.disabled);
  const m = t.members;
  const c = t.common;
  const accounts = useQuery({
    queryKey: ['member-accounts', user.id], queryFn: () => listMemberAccounts(user.id),
    gcTime: 0, refetchOnWindowFocus: false,
  });
  const items = accounts.data?.items ?? [];
  const targets = users.filter((u) => u.id !== user.id && !u.disabled);
  const [accountId, setAccountId] = useState<number>();
  const [toUserId, setToUserId] = useState<number>();
  const [permanent, setPermanent] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const deleting = kind === 'delete';
  const moving = canTransfer && (!deleting || (items.length > 0 && !permanent));
  const confirmingDeletion = deleting && (!items.length || permanent);
  const mismatch = confirmation.length > 0 && confirmation !== user.username;
  const ready = accounts.isSuccess && !accounts.isFetching &&
    (deleting || items.some((a) => a.id === accountId)) &&
    (moving ? targets.some((u) => u.id === toUserId) : confirmingDeletion && confirmation === user.username);

  const submit = async () => {
    if (!ready || saving) return;
    setSaving(true);
    setError(undefined);
    try {
      if (!deleting) await transferAccount(accountId!, toUserId!);
      else if (moving) await deleteUser(user.id, { transferAccountsTo: toUserId! });
      else await deleteUser(user.id, items.length ? { deleteAccounts: true } : undefined);
      message.success(deleting ? c.deleted : m.transferred);
      close();
      await Promise.all([USERS_KEY, ['auth'], ['accounts'], ['labels'], ['rules']].map((queryKey) => qc.invalidateQueries({ queryKey })));
    } catch (e) {
      setError(actionError(e, kind));
      setConfirmation('');
      setPermanent(false);
      setAccountId(undefined);
      setToUserId(undefined);
      await Promise.all([accounts.refetch(), qc.invalidateQueries({ queryKey: USERS_KEY })]);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open title={deleting ? m.deleteTitle(user.username) : m.transferTitle(user.username)}
      onOk={submit} onCancel={() => { if (!saving) close(); }} confirmLoading={saving}
      okText={deleting ? moving ? m.transferAndDelete : c.delete : m.transfer}
      okButtonProps={{ danger: deleting && !moving, disabled: !ready }} cancelButtonProps={{ disabled: saving }}
    >
      {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}
      {accounts.isPending ? <Spin /> : accounts.isError ? (
        <Alert type="error" title={c.operationFailed} action={<Button onClick={() => void accounts.refetch()}>{c.retry}</Button>} />
      ) : (
        <Form layout="vertical" disabled={saving} style={{ marginTop: 16 }}>
          {deleting && items.length > 0 && <>
            <ul style={{ maxHeight: 160, overflow: 'auto', overflowWrap: 'anywhere' }}>
              {items.map((a) => <li key={a.id}>{a.email}</li>)}
            </ul>
            <Form.Item>
              <Radio.Group value={moving ? 'transfer' : permanent ? 'delete' : undefined}
                onChange={(e) => { setPermanent(e.target.value === 'delete'); setConfirmation(''); }}>
                <Radio value="transfer" disabled={!canTransfer}>{m.transferRecommended}</Radio>
                <Radio value="delete">{m.permanent}</Radio>
              </Radio.Group>
            </Form.Item>
          </>}
          {!canTransfer && (!deleting || items.length > 0) && error !== m.disableBeforeTransfer &&
            <Alert type="info" showIcon title={m.disableBeforeTransfer} style={{ marginBottom: 16 }} />}
          {!deleting && canTransfer && <Form.Item label={m.mailbox} required>
            <Select value={accountId} onChange={setAccountId} options={items.map((a) => ({ value: a.id, label: a.email }))} />
          </Form.Item>}
          {moving && <>
            <Form.Item label={m.transferTo} required>
              <Select value={toUserId} onChange={setToUserId} options={targets.map((u) => ({ value: u.id, label: u.username }))} />
            </Form.Item>
            <Alert type="info" showIcon title={m.transferHint} />
          </>}
          {confirmingDeletion && <>
            <Alert type="warning" showIcon title={items.length ? m.deleteWarning : m.deleteMemberWarning} style={{ marginBottom: 16 }} />
            <Form.Item label={m.confirmUsername(user.username)} required
              validateStatus={mismatch ? 'error' : undefined} help={mismatch ? m.usernameMismatch : undefined}
            >
              <Input value={confirmation} onChange={(e) => setConfirmation(e.target.value)} autoComplete="off" spellCheck={false} />
            </Form.Item>
          </>}
        </Form>
      )}
    </Modal>
  );
}

export function MembersPage({ currentUserId }: { currentUserId: number }) {
  const users = useQuery({ queryKey: USERS_KEY, queryFn: listUsers });
  const [action, setAction] = useState<Action | null>(null);
  const identities = useMemberIdentities();
  const m = t.members;
  const c = t.common;

  return (
    <SettingsPage
      fill
      title={m.title}
      description={m.description}
      extra={<Button type="primary" icon={<PlusOutlined />} onClick={() => setAction({ kind: 'create' })}>{m.add}</Button>}
    >
      {users.isError && (
        <Alert
          type="error"
          showIcon
          title={users.error.message}
          style={{ marginBottom: 12 }}
          action={<Button size="small" loading={users.isFetching} onClick={() => void users.refetch()}>{c.retry}</Button>}
        />
      )}
      <TableFill>
        {(y) => (
          <Table<AdminUser>
            rowKey="id"
            bordered
            loading={users.isPending}
            dataSource={users.data?.items}
            pagination={false}
            scroll={{ x: 760, y }}
            locale={{ emptyText: m.empty }}
            columns={[
              { title: m.username, ellipsis: true, render: (_, user) => <>{user.username} {user.breakGlass && <Tooltip title={m.breakGlassDescription}><Tag color="orange">{m.breakGlass}</Tag></Tooltip>}</> },
              { title: m.role, width: 140, render: (_, user) => m.roles[user.role] },
              ...(identities.enabled ? [{ title: t.sso.identities, width: 260, render: (_: unknown, user: AdminUser) => <MemberIdentities canPrebind={user.canPrebind} protectedAccount={user.breakGlass} userId={user.id} identities={identities.items.filter((i) => i.userId === user.id)} /> }] : []),
              {
                title: m.status,
                width: 110,
                render: (_, user) => <Tag color={user.disabled ? undefined : 'success'}>{user.disabled ? c.disabled : c.enabled}</Tag>,
              },
              { title: m.accountCount, dataIndex: 'accountCount', width: 100, align: 'right' },
              { title: m.createdAt, width: 190, render: (_, user) => fullDate(user.createdAt) },
              {
                title: m.actions,
                width: 125,
                render: (_, user) => <>
                  {user.id === currentUserId && <Typography.Text type="secondary">{m.self}</Typography.Text>}
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        ...(user.accountCount > 0 && users.data?.items.some((u) => u.id !== user.id && !u.disabled)
                          ? [{
                            key: 'transfer', disabled: !user.disabled,
                            label: <>{m.transfer}{!user.disabled && <div><small>{m.disableBeforeTransfer}</small></div>}</>,
                          }] : []),
                        ...(user.id === currentUserId ? [] : [
                          { key: 'role', label: m.changeRole },
                          { key: 'status', label: user.disabled ? c.enable : c.disable },
                          ...(user.canResetPassword === false ? [] : [{ key: 'password', label: m.resetPassword }]),
                          { key: 'delete', label: c.delete, danger: true },
                        ].map((item) => ({ ...item, disabled: user.breakGlass, label: <span title={user.breakGlass ? m.breakGlassProtected : undefined}>{item.label}</span> }))),
                        ...(user.id === currentUserId && user.role === 'admin' ? [{ key: 'protection',
                          label: user.breakGlass ? m.unprotect : m.protect,
                        }] : []),
                      ],
                      onClick: ({ key }) => {
                        const kind = userActions.find((item) => item === key);
                        if (kind) setAction({ kind, user });
                      },
                    }}
                  >
                    <Button type="text" icon={<MoreOutlined />} aria-label={m.manage(user.username)} />
                  </Dropdown>
                </>,
              },
            ]}
          />
        )}
      </TableFill>
      {action && (action.kind === 'delete' || action.kind === 'transfer'
        ? <MailboxDialog action={action} users={users.data?.items ?? []} close={() => setAction(null)} />
        : <MemberDialog action={action} close={() => setAction(null)} />)}
    </SettingsPage>
  );
}
