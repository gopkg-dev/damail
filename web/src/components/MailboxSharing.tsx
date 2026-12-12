import { TeamOutlined } from '@ant-design/icons';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Drawer, Flex, Input, Popconfirm, Spin, Tag, Typography } from 'antd';
import { useState } from 'react';
import { api, getAuthStatus, type Account, type AccountSummary, type GrantScope, type MessageDetail } from '../api';
import { t } from '../i18n';
import { useAccounts } from '../hooks/data';

type Grant = { userId: number; username: string; scopes: GrantScope[] };
const scopes: GrantScope[] = ['read', 'organize', 'draft', 'send'];

function Permissions({ values }: { values: GrantScope[] }) {
  return <Flex wrap gap={4}>{values.map(s =>
    <Tag key={s} color={s === 'send' ? 'orange' : undefined}>{t.sharing.access[s]}</Tag>)}</Flex>;
}

export function SharedWithMe() {
  const shared = useAccounts().data?.filter(a => a.permissions);
  if (!shared?.length) return null;
  return <Flex vertical gap={8} style={{ marginBottom: 12, maxHeight: '25vh', overflowY: 'auto' }}>
    <Typography.Text strong>{t.sharing.sharedWithMe}</Typography.Text>
    {shared.map(a => <Flex key={a.id} align="center" wrap gap={8}>
      <Typography.Link href={`/mail?account=${a.id}`}>{a.email}</Typography.Link>
      <Permissions values={a.permissions!} />
    </Flex>)}
  </Flex>;
}

export function SharingDrawer({ account, close }: { account: Account; close: () => void }) {
  const text = t.sharing;
  const qc = useQueryClient();
  const [username, setUsername] = useState('');
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<GrantScope[]>(['read']);
  const path = `/api/sharing/accounts/${account.id}/grants`;
  const queryKey = ['mailbox-grants', account.id];
  const grants = useQuery({ queryKey, queryFn: () => api<Grant[]>(path) });
  const reset = () => { setUsername(''); setSelected(['read']); setEditing(false); };
  const update = useMutation({
    mutationFn: (remove?: number) => remove ? api(`${path}/${remove}`, { method: 'DELETE' })
      : api(path, { method: 'PUT', body: { username: username.trim(), scopes: selected } }),
    onSuccess: async () => {
      reset();
      await Promise.all([queryKey, ['accounts'], ['security-events'], ['audit-logs']].map(key => qc.invalidateQueries({ queryKey: key })));
    },
  });
  const error = grants.error ?? update.error;
  return <Drawer open title={<><TeamOutlined /> {text.share}</>} size={480} onClose={close}>
    <Flex vertical gap={16}>
      <div>
        <Typography.Title level={5} style={{ marginTop: 0, overflowWrap: 'anywhere' }}>{account.email}</Typography.Title>
        <Typography.Text type="secondary">{text.hint}</Typography.Text>
      </div>
      <Input aria-label={text.username} placeholder={text.username} value={username} disabled={editing || update.isPending}
        onChange={e => setUsername(e.target.value)} autoComplete="off" />
      {scopes.map(s => <Checkbox key={s} checked={selected.includes(s)}
        disabled={update.isPending || s === 'read' || (s === 'draft' && selected.includes('send'))}
        onChange={e => setSelected(current => e.target.checked
          ? scopes.filter(v => current.includes(v) || v === s || (s === 'send' && v === 'draft'))
          : current.filter(v => v !== s))}>
        <Typography.Text strong>{text.access[s]}</Typography.Text>
        <div><Typography.Text type="secondary">{text.details[s]}</Typography.Text></div>
      </Checkbox>)}
      {error && <Alert type="error" title={error.message} />}
      <Flex gap={8}>
        <Button type="primary" disabled={!username.trim()} loading={update.isPending} onClick={() => update.mutate(undefined)}>
          {editing ? text.save : text.add}
        </Button>
        {editing && <Button onClick={reset}>{text.cancel}</Button>}
      </Flex>
      <Typography.Text strong>{text.people} · {grants.data?.length ?? 0}</Typography.Text>
      {grants.isPending && <Spin />}
      {grants.data?.length === 0 && <Typography.Text type="secondary">{text.empty}</Typography.Text>}
      {grants.data?.map(g => <Flex key={g.userId} vertical gap={6}>
        <Flex align="center" gap={6} wrap>
          <Typography.Text strong style={{ flex: 1, overflowWrap: 'anywhere' }}>{g.username}</Typography.Text>
          <Button size="small" type="link" disabled={update.isPending}
            onClick={() => { setUsername(g.username); setSelected(g.scopes); setEditing(true); }}>{text.edit}</Button>
          <Popconfirm title={text.revoke} description={text.revokeHint} onConfirm={() => update.mutate(g.userId)}>
            <Button type="link" danger size="small" disabled={update.isPending}>{text.revoke}</Button>
          </Popconfirm>
        </Flex>
        <Permissions values={g.scopes} />
      </Flex>)}
    </Flex>
  </Drawer>;
}

export function ReplyClaim({ message, account }: { message: MessageDetail; account?: AccountSummary }) {
  const qc = useQueryClient();
  const auth = useQuery({ queryKey: ['auth'], queryFn: getAuthStatus });
  const { claim } = message;
  const change = useMutation({
    mutationFn: () => api(`/api/sharing/messages/${message.id}/claim`, { method: claim ? 'DELETE' : 'PUT' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['thread'] }),
  });
  const canClaim = account?.permissions ? account.permissions.some(s => s === 'draft' || s === 'organize')
    : account?.teamMailbox || account?.sharedByMe;
  if (!claim && !canClaim) return null;
  return <Flex gap={6} align="center" wrap onClick={e => e.stopPropagation()}>
    {claim && <Tag color="blue">{t.sharing.claimed(claim.username)}</Tag>}
    {(!claim || !account?.permissions || claim.userId === auth.data?.user?.id) &&
      <Button size="small" loading={change.isPending} onClick={() => change.mutate()}>{claim ? t.sharing.release : t.sharing.claim}</Button>}
    {change.error && <Typography.Text type="danger">{change.error.message}</Typography.Text>}
  </Flex>;
}
