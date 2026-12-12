import { SafetyCertificateOutlined } from '@ant-design/icons';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Drawer, Empty, Flex, Spin, Switch, Tooltip, Typography } from 'antd';
import { useState } from 'react';
import { api } from '../api';
import { t } from '../i18n';
import { fullDate } from '../lib/format';

type RecordRow = { id: number; sentAt: string; sender: string; recipients: string[]; subject: string };
const path = '/api/sharing/outbound';
const queryKey = ['outbound-policy'];
export function useOutboundPolicy() {
  return useQuery({ queryKey, queryFn: () => api<{ enabled: boolean }>(path), refetchInterval: 60_000, staleTime: 15_000 });
}

export function AuditNotice() {
  const enabled = useOutboundPolicy().data?.enabled;
  if (!enabled) return null;
  return <Tooltip title={t.sharing.auditHint}>
    <Typography.Text type="secondary" style={{ padding: '4px 16px 8px', fontSize: 12 }}>
      <SafetyCertificateOutlined /> {t.sharing.auditOn}
    </Typography.Text>
  </Tooltip>;
}

function Records() {
  const text = t.sharing;
  const result = useInfiniteQuery({
    queryKey: ['outbound-records'], initialPageParam: 0, gcTime: 0,
    queryFn: ({ pageParam }) => api<{ items: RecordRow[] }>(`${path}/records${pageParam ? `?before=${pageParam}` : ''}`),
    getNextPageParam: ({ items }) => items.length === 50 ? items.at(-1)?.id : undefined,
  });
  if (result.error) return <Alert type="error" title={result.error.message} />;
  const rows = result.data?.pages.flatMap(p => p.items);
  if (!rows) return <Spin />;
  if (!rows.length) return <Empty description={text.noRecords} />;
  return <>
    {rows.map(row => <Flex key={row.id} vertical gap={4} style={{ overflowWrap: 'anywhere', paddingBottom: 14, borderBottom: '1px solid var(--ant-color-border-secondary)' }}>
      <Typography.Text type="secondary">{fullDate(row.sentAt)}</Typography.Text>
      <Typography.Text strong>{row.subject || t.outbox.noSubject}</Typography.Text>
      <span>{text.sender} · {row.sender}</span>
      <span>{text.recipients} · {row.recipients.join(', ')}</span>
    </Flex>)}
    {result.hasNextPage && <Button loading={result.isFetchingNextPage} onClick={() => void result.fetchNextPage()}>{text.more}</Button>}
  </>;
}

export function OutboundAudit() {
  const text = t.sharing;
  const [open, setOpen] = useState(false);
  const policy = useOutboundPolicy();
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (enabled: boolean) => api<{ enabled: boolean }>(path, { method: 'PUT', body: { enabled } }),
    onSuccess: value => {
      qc.setQueryData(queryKey, value);
      void qc.invalidateQueries({ queryKey: ['audit-logs'] });
    },
  });
  const error = policy.error ?? save.error;
  return <>
    <Button icon={<SafetyCertificateOutlined />} onClick={() => setOpen(true)}>{text.audit}</Button>
    <Drawer open={open} title={text.audit} onClose={() => setOpen(false)} size={560}>
      <Flex vertical gap={16}>
        <Flex align="center" justify="space-between">
          <Typography.Text strong>{text.policy}</Typography.Text>
          <Switch aria-label={text.policy} checked={!!policy.data?.enabled} disabled={!policy.data} loading={save.isPending}
            onChange={v => save.mutate(v)} />
        </Flex>
        <Typography.Text type="secondary">{text.policyHint}</Typography.Text>
        <Alert type="info" showIcon title={text.auditHint} />
        {error && <Alert type="error" title={error.message} />}
        {open && policy.data?.enabled && <Records />}
      </Flex>
    </Drawer>
  </>;
}
