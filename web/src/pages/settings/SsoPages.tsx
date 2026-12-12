import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Flex, Form, Input, Modal, Popconfirm, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import { useState } from 'react';
import { ApiError, ssoErrorMessage } from '../../api';
import { createScimToken, deleteIdentityProvider, getSsoPolicy, listIdentityProviders, listScimTokens, revokeScimToken, saveIdentityProvider, saveSsoPolicy, testIdentityProvider, type IdentityProvider, type ProviderInput, type ScimToken, type SsoPolicy } from '../../api/sso';
import { SettingsPage, SettingRow } from '../../components/SettingsPage';
import { t } from '../../i18n';
import { fullDate } from '../../lib/format';

export function ssoError(error: unknown) {
  if (error instanceof ApiError) return ssoErrorMessage(error.code) ?? error.message;
  return error instanceof Error ? error.message : t.sso.failed;
}
export function SsoAddresses({ provider }: { provider: IdentityProvider }) {
  return <Space vertical style={{ width: '100%' }}>
    <Typography.Text>{t.sso.callback}</Typography.Text><Typography.Paragraph copyable style={{ overflowWrap: 'anywhere' }}>{provider.callbackUrl}</Typography.Paragraph>
    <Typography.Text>{t.sso.backchannel}</Typography.Text><Typography.Paragraph copyable style={{ overflowWrap: 'anywhere' }}>{provider.backchannelLogoutUrl}</Typography.Paragraph>
  </Space>;
}
const defaults: ProviderInput = { slug: '', name: '', type: 'oidc', issuer: '', clientId: '', scopes: 'openid profile email', claims: { username: 'preferred_username', email: 'email', name: 'name', groups: 'groups' }, allowedEmailDomains: [], jitProvisioning: false, defaultRole: 'member', adminGroups: [], requireEmailVerified: true, sessionMaxAgeSec: null, enabled: false };
function ProviderDialog({ provider, close }: { provider: IdentityProvider | null; close: () => void }) {
  const [form] = Form.useForm<ProviderInput>();
  const qc = useQueryClient(); const { message } = App.useApp();
  const [busy, setBusy] = useState(false); const [error, setError] = useState<string>();
  const [clearSecret, setClearSecret] = useState(false);
  const sessionOptions = [
    { value: 0, label: t.sso.sessionDefault },
    ...[1, 8, 12].map((hours) => ({ value: hours * 3600, label: t.accountForm.hours(hours) })),
    ...[1, 7, 30].map((days) => ({ value: days * 86400, label: t.sso.sessionDays(days) })),
  ];
  const savedDuration = provider?.sessionMaxAgeSec;
  if (savedDuration != null && !sessionOptions.some((option) => option.value === savedDuration)) {
    sessionOptions.push({ value: savedDuration, label: t.sso.sessionSeconds(savedDuration) });
  }
  const submit = async (values: ProviderInput) => {
    setBusy(true); setError(undefined);
    try {
      await saveIdentityProvider({ ...values, type: 'oidc', clientSecret: clearSecret ? '' : values.clientSecret || undefined }, provider?.id);
      await qc.invalidateQueries({ queryKey: ['sso-providers'] }); await qc.invalidateQueries({ queryKey: ['sso-public'] });
      message.success(t.common.saved); close();
    } catch (e) { setError(ssoError(e)); } finally { setBusy(false); }
  };
  return <Modal open title={provider ? t.sso.edit : t.sso.add} onCancel={close} onOk={() => form.submit()} confirmLoading={busy} width={680} okText={t.common.save}>
    <Form form={form} layout="vertical" initialValues={provider ?? defaults} onFinish={submit} disabled={busy}>
      {error && <Alert type="error" showIcon title={error} />}
      <Form.Item name="name" label={t.sso.name} rules={[{ required: true }]}><Input maxLength={100} /></Form.Item>
      <Form.Item name="slug" label={t.sso.slug} rules={[{ required: true }, { pattern: /^[a-z][a-z0-9-]{0,47}$/ }]}><Input maxLength={48} /></Form.Item>
      <Form.Item name="issuer" label={t.sso.issuer} extra={t.sso.privateHint} rules={[{ required: true }, { type: 'url' }]}><Input /></Form.Item>
      <Form.Item name="clientId" label={t.sso.clientId} rules={[{ required: true }]}><Input /></Form.Item>
      {provider && <Typography.Paragraph type="secondary">{t.sso.immutableHint}</Typography.Paragraph>}
      {provider?.hasClientSecret && <Form.Item label={t.sso.clearSecret}>
        <Switch checked={clearSecret} onChange={setClearSecret} />
      </Form.Item>}
      {!clearSecret && <Form.Item name="clientSecret" label={t.sso.clientSecret}><Input.Password autoComplete="new-password" placeholder={provider?.hasClientSecret ? t.sso.secretPlaceholder : undefined} /></Form.Item>}
      <Form.Item name="scopes" label={t.sso.scopes} rules={[{ required: true }]}><Input /></Form.Item>
      <Flex gap={12} wrap>
        {(['username', 'email', 'name', 'groups'] as const).map((key) => <Form.Item key={key} name={['claims', key]} label={t.sso[`${key}Claim`]} rules={[{ required: true }]} style={{ flex: '1 1 200px' }}><Input /></Form.Item>)}
      </Flex>
      <Form.Item name="allowedEmailDomains" label={t.sso.domains} extra={t.sso.domainsHint}><Select mode="tags" tokenSeparators={[',', ' ']} /></Form.Item>
      <Form.Item name="jitProvisioning" label={t.sso.jit} valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="defaultRole" label={t.sso.defaultRole}><Select options={(['member', 'admin'] as const).map((value) => ({ value, label: t.members.roles[value] }))} /></Form.Item>
      <Form.Item name="adminGroups" label={t.sso.adminGroups} extra={t.sso.adminGroupsHint}><Select mode="tags" tokenSeparators={[',']} /></Form.Item>
      <Form.Item name="requireEmailVerified" label={t.sso.verified} valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="sessionMaxAgeSec" label={t.sso.sessionMaxAge} extra={t.sso.sessionMaxAgeHint}
        getValueProps={(v: number | null | undefined) => ({ value: v ?? 0 })} normalize={(v: number) => v || null}>
        <Select options={sessionOptions} />
      </Form.Item>
      <Form.Item name="enabled" label={t.sso.enabled} valuePropName="checked"><Switch /></Form.Item>
      {provider && <SsoAddresses provider={provider} />}
    </Form>
  </Modal>;
}
function PolicySwitch({ field }: { field: keyof SsoPolicy }) {
  const query = useQuery({ queryKey: ['sso-policy'], queryFn: getSsoPolicy }); const qc = useQueryClient(); const { message, modal } = App.useApp(); const [busy, setBusy] = useState(false);
  const hard = field === 'scimHardDelete';
  const save = async (value: boolean) => {
    if (!query.data) return;
    setBusy(true);
    try { await saveSsoPolicy({ ...query.data, [field]: value }); await qc.invalidateQueries({ queryKey: ['sso-policy'] }); await qc.invalidateQueries({ queryKey: ['sso-public-policy'] }); }
    catch (e) { message.error(ssoError(e)); } finally { setBusy(false); }
  };
  return <div className="setting-rows"><SettingRow title={hard ? t.sso.hardDelete : t.sso.policy} desc={hard ? t.sso.hardDeleteHint : t.sso.policyHint}>
    <Switch checked={query.data?.[field] ?? false} disabled={!query.data} loading={busy} onChange={(value) => { if (hard && value) modal.confirm({ title: t.sso.hardDeleteConfirm, okButtonProps: { danger: true }, onOk: () => save(value) }); else void save(value); }} />
  </SettingRow>{query.isError && <Alert type="error" title={ssoError(query.error)} />}</div>;
}
export function SsoSettingsPage() {
  const query = useQuery({ queryKey: ['sso-providers'], queryFn: listIdentityProviders }); const qc = useQueryClient(); const { message } = App.useApp();
  const [editing, setEditing] = useState<IdentityProvider | null | undefined>(); const [testing, setTesting] = useState<number>();
  const remove = async (id: number) => { try { await deleteIdentityProvider(id); await qc.invalidateQueries({ queryKey: ['sso-providers'] }); await qc.invalidateQueries({ queryKey: ['sso-public'] }); } catch (e) { message.error(ssoError(e)); } };
  const test = async (id: number) => { setTesting(id); try { const result = await testIdentityProvider(id); message.success(t.sso.testOk(result.signingKeys)); } catch (e) { message.error(ssoError(e)); } finally { setTesting(undefined); } };
  return <SettingsPage title={t.sso.title} description={t.sso.description} extra={<Button type="primary" onClick={() => setEditing(null)}>{t.sso.add}</Button>}>
    <PolicySwitch field="disableMemberPassword" />
    {query.isError && <Alert type="error" title={ssoError(query.error)} />}
    <Table<IdentityProvider> rowKey="id" loading={query.isPending} dataSource={query.data?.items} pagination={false} locale={{ emptyText: t.sso.noProviders }} expandable={{ expandedRowRender: (p) => <SsoAddresses provider={p} /> }} columns={[
      { title: t.sso.name, dataIndex: 'name' }, { title: t.sso.issuer, dataIndex: 'issuer', ellipsis: true },
      { title: t.members.status, render: (_, p) => <Tag color={p.enabled ? 'success' : undefined}>{p.enabled ? t.common.enabled : t.common.disabled}</Tag> },
      { title: t.members.actions, render: (_, p) => <Space wrap><Button size="small" onClick={() => setEditing(p)}>{t.common.edit}</Button><Button size="small" loading={testing === p.id} onClick={() => void test(p.id)}>{t.sso.test}</Button><Popconfirm title={t.sso.deleteConfirm} onConfirm={() => remove(p.id)}><Button size="small" danger>{t.common.delete}</Button></Popconfirm></Space> },
    ]} />
    {editing !== undefined && <ProviderDialog provider={editing} close={() => setEditing(undefined)} />}
  </SettingsPage>;
}
export function ScimSettingsPage() {
  const query = useQuery({ queryKey: ['scim-tokens'], queryFn: listScimTokens }); const providers = useQuery({ queryKey: ['sso-providers'], queryFn: listIdentityProviders }); const qc = useQueryClient(); const { message } = App.useApp();
  const [open, setOpen] = useState(false); const [secret, setSecret] = useState<string>(); const [busy, setBusy] = useState(false); const [form] = Form.useForm<{ name: string; providerId: number }>();
  const create = async (values: { name: string; providerId: number }) => { setBusy(true); try { const result = await createScimToken(values); setSecret(result.token); setOpen(false); form.resetFields(); await qc.invalidateQueries({ queryKey: ['scim-tokens'] }); } catch (e) { message.error(ssoError(e)); } finally { setBusy(false); } };
  const revoke = async (id: number) => { try { await revokeScimToken(id); await qc.invalidateQueries({ queryKey: ['scim-tokens'] }); } catch (e) { message.error(ssoError(e)); } };
  return <SettingsPage title={t.sso.scimTitle} description={t.sso.scimHint} extra={<Button type="primary" disabled={!providers.data?.items.length} onClick={() => setOpen(true)}>{t.sso.createToken}</Button>}>
    <Typography.Text>{t.sso.baseUrl}</Typography.Text><Typography.Paragraph copyable>{query.data?.baseUrl}</Typography.Paragraph>
    <PolicySwitch field="scimHardDelete" />
    {query.isError && <Alert type="error" title={ssoError(query.error)} />}
    {!providers.isPending && !providers.data?.items.length && <Alert type="info" title={t.sso.noProviders} />}
    <Table<ScimToken> rowKey="id" loading={query.isPending} dataSource={query.data?.items} pagination={false} columns={[
      { title: t.sso.tokenName, dataIndex: 'name' }, { title: t.sso.provider, render: (_, v) => providers.data?.items.find((p) => p.id === v.providerId)?.name },
      { title: t.members.status, render: (_, v) => v.revokedAt ? t.common.disabled : t.common.enabled },
      { title: t.members.createdAt, render: (_, v) => fullDate(v.createdAt) },
      { title: t.members.actions, render: (_, v) => <Popconfirm title={t.sso.revokeConfirm} onConfirm={() => revoke(v.id)}><Button danger disabled={Boolean(v.revokedAt)}>{t.sso.revoke}</Button></Popconfirm> },
    ]} />
    <Modal open={open} title={t.sso.createToken} onCancel={() => setOpen(false)} onOk={() => form.submit()} confirmLoading={busy}>
      <Form form={form} layout="vertical" onFinish={create}><Form.Item name="name" label={t.sso.tokenName} rules={[{ required: true }]}><Input maxLength={100} /></Form.Item><Form.Item name="providerId" label={t.sso.provider} rules={[{ required: true }]}><Select options={providers.data?.items.map((p) => ({ value: p.id, label: p.name }))} /></Form.Item></Form>
    </Modal>
    <Modal open={Boolean(secret)} title={t.sso.tokenOnce} onCancel={() => setSecret(undefined)} footer={<Button type="primary" onClick={() => setSecret(undefined)}>{t.common.close}</Button>}><Typography.Paragraph copyable style={{ overflowWrap: 'anywhere' }}>{secret}</Typography.Paragraph></Modal>
  </SettingsPage>;
}
