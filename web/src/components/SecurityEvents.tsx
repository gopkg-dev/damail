import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Flex, Modal, Spin, Typography } from 'antd';
import { useState } from 'react';
import { api } from '../api';
import { t } from '../i18n';
import { fullDate } from '../lib/format';

type Change = {
  id: number;
  event: 'grant_added' | 'grant_changed' | 'grant_removed' | 'transfer_in' | 'transfer_out' | 'identity_bound' | 'identity_unbound' | 'password_reset' | 'disabled' | 'enabled';
  actor: string;
  createdAt: string;
  readAt: string | null;
  email: string | null;
};

export function SecurityEvents({ userId, history = false }: { userId: number; history?: boolean }) {
  const [dismissed, setDismissed] = useState(0);
  const qc = useQueryClient();
  const text = t.securityEvents;
  const query = useInfiniteQuery({
    queryKey: ['security-events', userId, history],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      if (!history) params.set('unread', '1');
      if (pageParam) params.set('before', String(pageParam));
      return api<{ items: Change[] }>(`/api/auth/security-events?${params}`);
    },
    getNextPageParam: ({ items }) => items.length === 50 ? items.at(-1)?.id : undefined,
  });
  const read = useMutation({
    mutationFn: (id: number) => api(`/api/auth/security-events/${id}/read`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['security-events', userId] }),
  });
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  const newest = items[0]?.id ?? 0;
  const error = query.error || read.error;
  const list = <Flex vertical gap={12} style={{ maxHeight: '45vh', overflow: 'auto', overflowWrap: 'anywhere' }}>
    {error && <Alert type="error" title={error.message} />}
    {query.isPending ? <Spin /> : !items.length && <Typography.Text type="secondary">{text.empty}</Typography.Text>}
    {items.map((item) => <Flex key={item.id} gap={8} align="center" justify="space-between">
      <div>
        <Typography.Text strong={!item.readAt}>{text[item.event]} {item.email}</Typography.Text>
        <div><Typography.Text type="secondary">{fullDate(item.createdAt)} · {text.by} {item.actor}</Typography.Text></div>
      </div>
      {!item.readAt && <Button size="small" loading={read.isPending && read.variables === item.id} onClick={() => read.mutate(item.id)}>{text.read}</Button>}
    </Flex>)}
    {query.hasNextPage && <Button loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{text.more}</Button>}
  </Flex>;
  if (history && !items.length && !error) return null;
  if (history) return <><Typography.Title level={5}>{text.title}</Typography.Title>{list}</>;
  return <Modal open={newest > dismissed} title={text.unread} footer={null} onCancel={() => setDismissed(newest)}>{list}</Modal>;
}
