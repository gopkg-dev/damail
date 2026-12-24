import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Card, Flex, Form, Modal, Segmented, Select, Spin, Tag, Typography } from 'antd';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, type AccountSummary, type AiSettings } from '../../api';
import { SettingRow } from '../../components/SettingsPage';
import { useAccounts } from '../../hooks/data';
import { t } from '../../i18n';

type Model = Pick<AiSettings, 'channelId' | 'model' | 'effort'>;
export type MailboxModel = Model & { accountId: number; error: string | null };

function ModelSummary({ settings, override }: { settings: AiSettings; override?: MailboxModel }) {
  const { channelId, model, effort } = override ?? settings;
  const ch = settings.channels.find((c) => c.id === channelId);
  return (
    <Flex vertical gap={4} style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      <Flex align="center" wrap gap={6}>
        <Tag color={override ? 'blue' : undefined} style={{ margin: 0 }}>{override ? t.analysis.custom : t.analysis.inherit}</Tag>
        {channelId && <Typography.Text>{ch?.name ?? channelId}</Typography.Text>}
        <Typography.Text strong>{channelId && model ? model : t.aiSettings.notSet}</Typography.Text>
        {ch?.provider === 'anthropic' && <Typography.Text type="secondary">{t.aiSettings.effort} · {t.assistant.effort[effort]}</Typography.Text>}
      </Flex>
      {override?.error && <Typography.Text type="danger">{override.error}</Typography.Text>}
    </Flex>
  );
}

function ModelEditor({ account, settings, override, close }: {
  account: AccountSummary;
  settings: AiSettings;
  override?: MailboxModel;
  close: () => void;
}) {
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [custom, setCustom] = useState(!!override);
  const [channelId, setChannelId] = useState(override?.channelId ?? settings.channelId);
  const [model, setModel] = useState(override?.model ?? settings.model);
  const [effort, setEffort] = useState(override?.effort ?? settings.effort);
  const channel = settings.channels.find((c) => c.id === channelId);
  const valid = channel?.models.includes(model);
  const save = async () => {
    setSaving(true);
    try {
      await api(`/api/admin/ai/analysis/${account.id}`, {
        method: 'PUT',
        body: { override: custom ? { channelId, model, effort } : null },
      });
      await qc.invalidateQueries({ queryKey: ['ai-analysis'] });
      message.success(t.common.saved);
      close();
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open
      title={account.email}
      onCancel={close}
      onOk={save}
      okText={t.common.save}
      confirmLoading={saving}
      okButtonProps={{ disabled: custom && !valid }}
    >
      <Flex vertical gap={16}>
        <Segmented
          block
          value={custom ? 'custom' : 'default'}
          options={[{ value: 'default', label: t.analysis.inherit }, { value: 'custom', label: t.analysis.custom }]}
          onChange={(v) => setCustom(v === 'custom')}
        />
        {custom ? (
          <Form layout="vertical" component={false}>
            <Form.Item label={t.aiSettings.channel} style={{ margin: 0 }}>
              <Select
                aria-label={t.aiSettings.channel}
                value={channel?.id}
                options={settings.channels.map((c) => ({ value: c.id, label: c.name }))}
                placeholder={t.aiSettings.channelRequired}
                onChange={(id) => {
                  setChannelId(id);
                  setModel('');
                  setEffort('low');
                }}
              />
            </Form.Item>
            <Form.Item label={t.aiSettings.model} style={{ margin: 0 }}>
              <Select
                aria-label={t.aiSettings.model}
                showSearch
                disabled={!channel?.models.length}
                value={valid ? model : undefined}
                placeholder={t.analysis.pickModel}
                options={channel?.models.map((m) => ({ value: m, label: m }))}
                onChange={setModel}
              />
            </Form.Item>
            {channel?.provider === 'anthropic' && (
              <Form.Item label={t.aiSettings.effort} style={{ margin: 0 }}>
                <Select
                  aria-label={t.aiSettings.effort}
                  value={effort}
                  options={(['low', 'medium', 'high', 'xhigh', 'max'] as const).map((v) => ({ value: v, label: t.assistant.effort[v] }))}
                  onChange={setEffort}
                />
              </Form.Item>
            )}
            <Typography.Text type="secondary">
              {t.analysis.modelHelp} <Link to="/ai/models" style={{ whiteSpace: 'nowrap' }}>{t.analysis.goModels}</Link>
            </Typography.Text>
          </Form>
        ) : <ModelSummary settings={settings} />}
      </Flex>
    </Modal>
  );
}

export function MailboxModels({ overrides }: { overrides: MailboxModel[] }) {
  const accounts = useAccounts();
  const settings = useQuery({ queryKey: ['ai-settings'], queryFn: () => api<AiSettings>('/api/admin/ai') });
  const [editing, setEditing] = useState<AccountSummary>();
  const error = accounts.error ?? settings.error;
  if (error) return <Alert type="error" title={t.analysis.loadFailed} description={error.message} />;
  if (!accounts.data || !settings.data) return <Spin />;
  if (!accounts.data.length) return null;
  const byAccount = new Map(overrides.map((o) => [o.accountId, o]));
  const ai = settings.data;
  return (
    <Card size="small" title={t.analysis.mailboxModels} styles={{ body: { paddingBottom: 0 } }}>
      <Typography.Text type="secondary">{t.analysis.mailboxModelsDesc}</Typography.Text>
      <div className="setting-rows" style={{ overflowWrap: 'anywhere' }}>
        {accounts.data.map((a) => (
          <SettingRow key={a.id} title={a.name} desc={a.email}>
            <Flex align="center" justify="space-between" gap={8}>
              <ModelSummary settings={ai} override={byAccount.get(a.id)} />
              <Button size="small" onClick={() => setEditing(a)}>{t.analysis.change}</Button>
            </Flex>
          </SettingRow>
        ))}
      </div>
      {editing && <ModelEditor account={editing} settings={ai} override={byAccount.get(editing.id)} close={() => setEditing(undefined)} />}
    </Card>
  );
}
