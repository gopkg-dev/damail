import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Flex, Form, Input, Modal, Popconfirm, Select, Space, Tag, Typography } from 'antd';
import { useState } from 'react';
import { linkIdentity, listIdentities, listIdentityProviders, myIdentities, prebindIdentity, publicProviders, publicSsoPolicy, unlinkIdentity, type Identity } from '../api/sso';
import { t } from '../i18n';
import { ssoError } from '../pages/settings/SsoPages';
import { SettingsPage } from './SettingsPage';

export function SsoLoginButtons() {
  const providers = useQuery({ queryKey: ['sso-public'], queryFn: publicProviders });
  const policy = useQuery({ queryKey: ['sso-public-policy'], queryFn: publicSsoPolicy });
  if (!providers.data?.length && !policy.data?.disableMemberPassword) return null;
  return <Flex vertical gap={12} style={{ marginBottom: 16 }}>
    {providers.data?.map((p) => <Button key={p.slug} size="large" block href={`/api/auth/sso/${p.slug}/start?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}`}>{t.sso.login(p.name)}</Button>)}
    {policy.data?.disableMemberPassword && <Alert type="info" showIcon title={t.sso.adminPassword} />}
  </Flex>;
}
export function MySsoIdentities({ showPasswordHint = false }: { showPasswordHint?: boolean }) {
  const providers = useQuery({ queryKey: ['sso-public'], queryFn: publicProviders });
  const query = useQuery({ queryKey: ['sso-my-identities'], queryFn: myIdentities }); const qc = useQueryClient(); const { message } = App.useApp(); const [busy, setBusy] = useState<string>();
  const protectedAccount = query.data?.breakGlass;
  if (!protectedAccount && !providers.data?.length && !query.data?.items.length) return null;
  const bind = async (slug: string) => { setBusy(slug); try { const result = await linkIdentity(slug); window.location.assign(result.url); } catch (e) { message.error(ssoError(e)); setBusy(undefined); } };
  const remove = async (id: number) => { try { await unlinkIdentity(id); await qc.invalidateQueries({ queryKey: ['sso-my-identities'] }); await qc.invalidateQueries({ queryKey: ['auth'] }); } catch (e) { message.error(ssoError(e)); } };
  return <Flex vertical gap={12} style={{ marginTop: 16 }}>
    <Typography.Text strong>{t.sso.identities}</Typography.Text>
    <Typography.Text type="secondary">{t.sso.bindHint}</Typography.Text>
    {protectedAccount && <Alert type="info" showIcon title={t.sso.protectedHint} />}
    {showPasswordHint && query.data && !query.data.hasPassword && <Alert type="info" showIcon title={t.sso.ssoOnly} />}
    {query.isError && <Alert type="error" title={ssoError(query.error)} />}
    {query.data?.items.map((identity) => <Flex key={identity.id} gap={8} justify="space-between" align="center"><span><Tag>{identity.name}</Tag><Typography.Text style={{ overflowWrap: 'anywhere' }}>{identity.subject}</Typography.Text></span><Popconfirm title={t.sso.unbindConfirm} onConfirm={() => remove(identity.id)}><Button disabled={protectedAccount} size="small" danger>{t.sso.unbind}</Button></Popconfirm></Flex>)}
    <Space wrap>{providers.data?.map((p) => <Button key={p.slug} disabled={!query.data || protectedAccount} loading={busy === p.slug} onClick={() => void bind(p.slug)}>{t.sso.bind} · {p.name}</Button>)}</Space>
  </Flex>;
}
export function SsoIdentitiesPage() { return <SettingsPage title={t.sso.identities}><MySsoIdentities showPasswordHint /></SettingsPage>; }

export function MemberIdentities({ userId, identities, canPrebind, protectedAccount = false }: { canPrebind: boolean; userId: number; identities: Identity[]; protectedAccount?: boolean }) {
  const providers = useQuery({ queryKey: ['sso-providers'], queryFn: listIdentityProviders }); const qc = useQueryClient(); const { message } = App.useApp();
  const [open, setOpen] = useState(false); const [busy, setBusy] = useState(false); const [form] = Form.useForm<{ providerId: number; subject: string }>();
  const refresh = () => qc.invalidateQueries({ queryKey: ['sso-identities'] });
  const bind = async (values: { providerId: number; subject: string }) => { setBusy(true); try { await prebindIdentity(userId, values); await refresh(); setOpen(false); form.resetFields(); } catch (e) { message.error(ssoError(e)); } finally { setBusy(false); } };
  const remove = async (id: number) => { try { await unlinkIdentity(id, userId); await refresh(); } catch (e) { message.error(ssoError(e)); } };
  return <Space vertical>
    {identities.map((identity) => <Flex key={identity.id} gap={8} align="center"><Tag title={identity.subject}>{identity.name}: {identity.subject}</Tag><Popconfirm title={t.sso.unbindConfirm} onConfirm={() => remove(identity.id)}><Button disabled={protectedAccount} title={protectedAccount ? t.members.breakGlassProtected : undefined} size="small" type="link" danger>{t.sso.unbind}</Button></Popconfirm></Flex>)}
    <Button disabled={!canPrebind} title={protectedAccount ? t.members.breakGlassProtected : t.sso.prebindHint} size="small" onClick={() => setOpen(true)}>{t.sso.prebind}</Button>
    <Modal open={open} title={t.sso.prebind} onCancel={() => setOpen(false)} onOk={() => form.submit()} confirmLoading={busy}>
      <Typography.Paragraph>{t.sso.prebindHint} {t.sso.bindHint}</Typography.Paragraph>
      <Form form={form} layout="vertical" onFinish={bind}><Form.Item name="providerId" label={t.sso.provider} rules={[{ required: true }]}><Select options={providers.data?.items.map((p) => ({ value: p.id, label: p.name }))} /></Form.Item><Form.Item name="subject" label={t.sso.subject} rules={[{ required: true }]}><Input maxLength={512} /></Form.Item></Form>
    </Modal>
  </Space>;
}
export function useMemberIdentities() {
  const providers = useQuery({ queryKey: ['sso-providers'], queryFn: listIdentityProviders });
  const identities = useQuery({ queryKey: ['sso-identities'], queryFn: listIdentities, enabled: Boolean(providers.data?.items.length) });
  return { enabled: Boolean(providers.data?.items.length), items: identities.data?.items ?? [] };
}
