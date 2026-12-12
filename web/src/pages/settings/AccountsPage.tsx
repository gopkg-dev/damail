import { DeleteOutlined, EditOutlined, FolderOutlined, KeyOutlined, PlusOutlined, SignatureOutlined, SyncOutlined } from '@ant-design/icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { App, Button, Drawer, Empty, Flex, Popconfirm, Space, Spin, Switch, Table, Tag, Tooltip, Typography } from 'antd';
import { useEffect, useState } from 'react';
import { SignatureModal } from '../../components/SignatureModal';
import { AccountOrderButton } from '../../components/AccountOrderButton';
import { useSearchParams } from 'react-router';
import { api, type Account, type AccountSummary, type Folder } from '../../api';
import { useAccounts, useFolders } from '../../hooks/data';
import { useIsMobile } from '../../hooks/viewport';
import { folderLabel, fromNow, sortFolders } from '../../lib/format';
import { AccountForm, minutes, useSyncDefaults } from './AccountForm';
import { oauthProviderOf, startOAuth, useOAuthChannel } from './OAuth';
import { TableFill } from '../../components/TableFill';
import { t } from '../../i18n';

const STATUS_COLOR: Record<AccountSummary['status'], string> = {
  idle: 'success',
  syncing: 'processing',
  connecting: 'warning',
  error: 'error',
  disabled: 'default',
};

// 窄列的表头不折行
const noWrap = () => ({ style: { whiteSpace: 'nowrap' as const } });

function FoldersDrawer({ account, onClose }: { account: Account | null; onClose: () => void }) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const isMobile = useIsMobile();
  const folders = useFolders();
  const list = sortFolders((folders.data ?? []).filter((f) => f.accountId === account?.id));

  const toggle = async (f: Folder, syncEnabled: boolean) => {
    try {
      await api(`/api/admin/folders/${f.id}`, { method: 'PATCH', body: { syncEnabled } });
      await qc.invalidateQueries({ queryKey: ['folders'] });
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  return (
    <Drawer open={!!account} onClose={onClose} title={t.accounts.foldersTitle(account?.email ?? '')} size={isMobile ? '100%' : 480}>
      <Typography.Paragraph type="secondary">{t.accounts.foldersHint}</Typography.Paragraph>
      <Table<Folder>
        rowKey="id"
        bordered
        size="small"
        pagination={false}
        scroll={{ x: 320 }}
        dataSource={list}
        columns={[
          { title: t.accounts.folder, render: (_, f) => folderLabel(f), ellipsis: true },
          { title: t.accounts.messageCount, dataIndex: 'totalCount', width: 80 },
          {
            title: t.accounts.sync,
            width: 70,
            render: (_, f) => <Switch size="small" checked={f.syncEnabled} onChange={(v) => toggle(f, v)} />,
          },
        ]}
      />
    </Drawer>
  );
}

export function AccountsPage() {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const isMobile = useIsMobile();
  const [params, setParams] = useSearchParams();
  const summaries = useAccounts();
  const accounts = useQuery({ queryKey: ['admin-accounts'], queryFn: () => api<Account[]>('/api/admin/accounts') });
  const defaultPoll = useSyncDefaults().data?.pollIntervalSec;
  const [editing, setEditing] = useState<Account | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [foldersOf, setFoldersOf] = useState<Account | null>(null);
  const [signatureOf, setSignatureOf] = useState<Account | null>(null);

  // 授权在新标签页完成，结果页把结果传回来（详情已在结果页显示，这里只提示一下）
  useOAuthChannel({
    onResult: (r) => {
      if (!r.ok) return void message.error(t.accounts.authFailed(r.error));
      message.success(t.accounts.connected(r.email));
      setFormOpen(false);
      void qc.invalidateQueries({ queryKey: ['accounts'] });
      void qc.invalidateQueries({ queryKey: ['admin-accounts'] });
    },
  });

  useEffect(() => {
    if (params.get('add')) {
      setEditing(null);
      setFormOpen(true);
      setParams({}, { replace: true });
    }
  }, [params, setParams]);

  // 状态以 /v1/accounts 为准（SSE 会刷新它）
  const statusOf = (id: number) => summaries.data?.find((s) => s.id === id);

  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['accounts'] }), qc.invalidateQueries({ queryKey: ['admin-accounts'] })]);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) message.success(ok);
      await refresh();
    } catch (e) {
      message.error((e as Error).message);
    }
  };

  return (
    <div className="page-pad settings-flex-page">
      <Flex align="center" justify="space-between" style={{ marginBottom: 16 }} gap={16} wrap>
        <div style={{ minWidth: 0, flex: '1 1 200px' }}>
          <Typography.Title level={4} style={{ margin: 0 }}>
            {t.accounts.title}
          </Typography.Title>
          <Typography.Text type="secondary">{t.accounts.desc}</Typography.Text>
        </div>
        <Space wrap>
          <AccountOrderButton accounts={accounts.data ?? []} />
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => {
              setEditing(null);
              setFormOpen(true);
            }}
          >
            {t.accounts.add}
          </Button>
        </Space>
      </Flex>
      {isMobile ? (
        accounts.isPending ? (
          <Flex justify="center" style={{ padding: 32 }}>
            <Spin />
          </Flex>
        ) : !accounts.data?.length ? (
          <Empty style={{ marginBlock: 32 }} />
        ) : (
          <div className="mobile-card-list">
            {accounts.data.map((a) => {
              const s = statusOf(a.id);
              const status = s?.status ?? a.status;
              const err = s?.lastError ?? a.lastError;
              const pollSec = a.pollIntervalSec ?? defaultPoll;
              const serverText = a.protocol === 'graph' ? 'Microsoft Graph API' : `${a.imapHost}:${a.imapPort}`;
              const sigLabel = a.signatureHtml ? t.compose.editSignature : t.compose.addSignature;
              return (
                <div key={a.id} className="mobile-entity-card">
                  <div className="mobile-entity-head">
                    <div className="mobile-entity-identity">
                      <div className="mobile-entity-title">
                        <span>{a.name}</span>
                        {a.authType === 'oauth2' && (
                          <Tag color="blue" style={{ marginInlineEnd: 0, fontSize: 11 }}>
                            OAuth
                          </Tag>
                        )}
                        {a.aliases?.length > 0 && (
                          <Tooltip
                            title={
                              <span style={{ whiteSpace: 'pre-line' }}>
                                {a.aliases.map((x) => (x.name ? `${x.name} <${x.email}>` : x.email)).join('\n')}
                              </span>
                            }
                          >
                            <Tag style={{ marginInlineEnd: 0, fontSize: 11 }}>{t.accounts.aliasCount(a.aliases.length)}</Tag>
                          </Tooltip>
                        )}
                      </div>
                      <div className="mobile-entity-sub">{a.email}</div>
                    </div>
                    <div className="mobile-entity-controls">
                      <Tag color={STATUS_COLOR[status]} icon={s?.status === 'syncing' ? <SyncOutlined spin /> : undefined} style={{ marginInlineEnd: 0 }}>
                        {t.layout.accountStatus[status]}
                      </Tag>
                      <Switch
                        size="small"
                        checked={a.enabled}
                        aria-label={t.accounts.enabled}
                        onChange={(enabled) => run(() => api(`/api/admin/accounts/${a.id}`, { method: 'PATCH', body: { enabled } }))}
                      />
                    </div>
                  </div>
                  {err && <div className="mobile-entity-error">{err}</div>}
                  <div className="mobile-entity-meta">
                    <div className="mobile-entity-meta-item is-full">
                      <span className="mobile-entity-meta-label">{t.accounts.server}</span>
                      <span className="mobile-entity-meta-value">{serverText}</span>
                    </div>
                    <div className="mobile-entity-meta-item">
                      <span className="mobile-entity-meta-label">{t.accounts.messageCount}</span>
                      <span className="mobile-entity-meta-value">{s?.messageCount ?? '—'}</span>
                    </div>
                    <div className="mobile-entity-meta-item">
                      <span className="mobile-entity-meta-label">{t.accounts.lastSync}</span>
                      <span className="mobile-entity-meta-value">{fromNow(s?.lastSyncAt ?? a.lastSyncAt)}</span>
                    </div>
                    <div className="mobile-entity-meta-item is-full">
                      <span className="mobile-entity-meta-label">{t.accounts.pollInterval}</span>
                      <span className="mobile-entity-meta-value">
                        {pollSec ? `${minutes(pollSec)}${!a.pollIntervalSec ? ` · ${t.accounts.pollDefault}` : ''}` : '—'}
                      </span>
                    </div>
                  </div>
                  <div className="mobile-entity-actions">
                    <Button
                      icon={<SyncOutlined />}
                      disabled={!a.enabled}
                      onClick={() => run(() => api(`/api/admin/accounts/${a.id}/sync`, { method: 'POST' }), t.accounts.syncStarted)}
                    >
                      {t.accounts.syncNow}
                    </Button>
                    {a.authType === 'oauth2' && (
                      <Button icon={<KeyOutlined />} onClick={() => startOAuth(oauthProviderOf(a), a.id)}>
                        {t.accounts.reauthorize}
                      </Button>
                    )}
                    <Button icon={<FolderOutlined />} onClick={() => setFoldersOf(a)}>
                      {t.accounts.syncFolders}
                    </Button>
                    <Button icon={<SignatureOutlined />} onClick={() => setSignatureOf(a)}>
                      {sigLabel}
                    </Button>
                    <Button
                      icon={<EditOutlined />}
                      onClick={() => {
                        setEditing(a);
                        setFormOpen(true);
                      }}
                    >
                      {t.common.edit}
                    </Button>
                    <Popconfirm
                      title={t.accounts.deleteTitle}
                      description={t.accounts.deleteDesc}
                      okText={t.common.delete}
                      okButtonProps={{ danger: true }}
                      onConfirm={() => run(() => api(`/api/admin/accounts/${a.id}`, { method: 'DELETE' }), t.common.deleted)}
                    >
                      <Button danger icon={<DeleteOutlined />}>
                        {t.common.delete}
                      </Button>
                    </Popconfirm>
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : (
        <TableFill>
          {(y) => (
            <Table<Account>
              rowKey="id"
              bordered
              loading={accounts.isPending}
              dataSource={accounts.data}
              pagination={false}
              scroll={{ x: 1028, y }}
              columns={[
                {
                  title: t.accounts.account,
                  minWidth: 170,
                  render: (_, a) => (
                    <Flex vertical>
                      <Typography.Text strong>{a.name}</Typography.Text>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {a.email}
                        {a.authType === 'oauth2' && (
                          <Tag color="blue" style={{ marginInlineStart: 6, fontSize: 11 }}>
                            OAuth
                          </Tag>
                        )}
                        {a.aliases?.length > 0 && (
                          <Tooltip
                            title={
                              <span style={{ whiteSpace: 'pre-line' }}>
                                {a.aliases.map((x) => (x.name ? `${x.name} <${x.email}>` : x.email)).join('\n')}
                              </span>
                            }
                          >
                            <Tag style={{ marginInlineStart: 6, fontSize: 11 }}>{t.accounts.aliasCount(a.aliases.length)}</Tag>
                          </Tooltip>
                        )}
                      </Typography.Text>
                    </Flex>
                  ),
                },
                {
                  title: t.accounts.server,
                  dataIndex: 'imapHost',
                  width: 180,
                  render: (h, a) => (a.protocol === 'graph' ? 'Microsoft Graph API' : `${h}:${a.imapPort}`),
                  ellipsis: true,
                  responsive: ['lg'],
                },
                {
                  title: t.accounts.status,
                  width: 100,
                  render: (_, a) => {
                    const s = statusOf(a.id);
                    const status = s?.status ?? a.status;
                    const tag = (
                      <Tag color={STATUS_COLOR[status]} icon={s?.status === 'syncing' ? <SyncOutlined spin /> : undefined}>
                        {t.layout.accountStatus[status]}
                      </Tag>
                    );
                    const err = s?.lastError ?? a.lastError;
                    return err ? <Tooltip title={err}>{tag}</Tooltip> : tag;
                  },
                },
                { title: t.accounts.messageCount, width: 90, onHeaderCell: noWrap, render: (_, a) => statusOf(a.id)?.messageCount ?? '—' },
                { title: t.accounts.lastSync, width: 110, onHeaderCell: noWrap, render: (_, a) => fromNow(statusOf(a.id)?.lastSyncAt ?? a.lastSyncAt) },
                {
                  title: t.accounts.pollInterval,
                  width: 100,
                  render: (_, a) => {
                    // 没单独设置就用服务器默认值；收件箱实时推送（Graph 每分钟检查），这个间隔管其他文件夹
                    const sec = a.pollIntervalSec ?? defaultPoll;
                    if (!sec) return '—';
                    return (
                      <Tooltip title={a.protocol === 'graph' ? t.accountForm.pollTipGraph : t.accountForm.pollTip}>
                        <Flex vertical>
                          <span>{minutes(sec)}</span>
                          {!a.pollIntervalSec && (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {t.accounts.pollDefault}
                            </Typography.Text>
                          )}
                        </Flex>
                      </Tooltip>
                    );
                  },
                },
                {
                  title: t.accounts.enabled,
                  width: 70,
                  render: (_, a) => (
                    <Switch
                      size="small"
                      checked={a.enabled}
                      onChange={(enabled) => run(() => api(`/api/admin/accounts/${a.id}`, { method: 'PATCH', body: { enabled } }))}
                    />
                  ),
                },
                {
                  title: t.accounts.actions,
                  // OAuth 邮箱多一个「重新授权」，6 个按钮
                  width: 208,
                  fixed: isMobile ? undefined : 'end',
                  render: (_, a) => (
                    <Space size={0}>
                      <Tooltip title={t.accounts.syncNow}>
                        <Button
                          type="text"
                          icon={<SyncOutlined />}
                          disabled={!a.enabled}
                          onClick={() => run(() => api(`/api/admin/accounts/${a.id}/sync`, { method: 'POST' }), t.accounts.syncStarted)}
                        />
                      </Tooltip>
                      {a.authType === 'oauth2' && (
                        <Tooltip title={t.accounts.reauthorize}>
                          <Button type="text" icon={<KeyOutlined />} onClick={() => startOAuth(oauthProviderOf(a), a.id)} aria-label={t.accounts.reauthorize} />
                        </Tooltip>
                      )}
                      <Tooltip title={t.accounts.syncFolders}>
                        <Button type="text" icon={<FolderOutlined />} onClick={() => setFoldersOf(a)} />
                      </Tooltip>
                      <Tooltip title={a.signatureHtml ? t.compose.editSignature : t.compose.addSignature}>
                        <Button
                          type="text"
                          icon={<SignatureOutlined />}
                          aria-label={a.signatureHtml ? t.compose.editSignature : t.compose.addSignature}
                          onClick={() => setSignatureOf(a)}
                        />
                      </Tooltip>
                      <Tooltip title={t.common.edit}>
                        <Button
                          type="text"
                          icon={<EditOutlined />}
                          onClick={() => {
                            setEditing(a);
                            setFormOpen(true);
                          }}
                        />
                      </Tooltip>
                      <Popconfirm
                        title={t.accounts.deleteTitle}
                        description={t.accounts.deleteDesc}
                        okText={t.common.delete}
                        okButtonProps={{ danger: true }}
                        onConfirm={() => run(() => api(`/api/admin/accounts/${a.id}`, { method: 'DELETE' }), t.common.deleted)}
                      >
                        <Button type="text" danger icon={<DeleteOutlined />} />
                      </Popconfirm>
                    </Space>
                  ),
                },
              ]}
            />
          )}
        </TableFill>
      )}
      <AccountForm open={formOpen} account={editing} onClose={() => setFormOpen(false)} />
      <FoldersDrawer account={foldersOf} onClose={() => setFoldersOf(null)} />
      <SignatureModal account={signatureOf} open={!!signatureOf} onClose={() => setSignatureOf(null)} />
    </div>
  );
}
