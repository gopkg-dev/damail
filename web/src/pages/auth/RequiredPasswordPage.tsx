import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Flex, Form, Input, Typography } from 'antd';
import { useState } from 'react';
import { ApiError, api } from '../../api';
import { t } from '../../i18n';

type Values = { currentPassword: string; newPassword: string; confirmPassword: string };

export function RequiredPasswordPage() {
  const qc = useQueryClient();
  const [pending, setPending] = useState<'save' | 'logout'>();
  const [error, setError] = useState<string>();
  const a = t.auth;

  const submit = async (values?: Values) => {
    if (pending) return;
    setPending(values ? 'save' : 'logout');
    setError(undefined);
    try {
      if (values) {
        await api('/api/auth/account', {
          method: 'PUT',
          body: { currentPassword: values.currentPassword, newPassword: values.newPassword },
        });
        await qc.invalidateQueries({ queryKey: ['auth'] });
      } else {
        await api('/api/auth/logout', { method: 'POST' });
        window.location.replace('/');
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) await qc.invalidateQueries({ queryKey: ['auth'] });
      setError(err instanceof ApiError && err.code === 'password_unchanged' ? a.passwordUnchanged :
        err instanceof Error ? err.message : t.common.operationFailed);
    } finally {
      setPending(undefined);
    }
  };

  return (
    <Flex component="main" align="center" justify="center" style={{ minHeight: '100dvh', padding: 24 }}>
      <Card style={{ width: '100%', maxWidth: 440 }}>
        <Typography.Title level={1} style={{ fontSize: 24 }}>{a.requiredPasswordTitle}</Typography.Title>
        <Typography.Paragraph type="secondary">{a.requiredPasswordHint}</Typography.Paragraph>
        {error && <Alert type="error" showIcon title={error} style={{ marginBottom: 16 }} />}
        <Form<Values> layout="vertical" requiredMark={false} onFinish={submit}>
          <Form.Item name="currentPassword" label={a.temporaryPassword} rules={[{ required: true, message: a.passwordRequired }, { max: 200 }]}>
            <Input.Password autoComplete="current-password" autoFocus disabled={Boolean(pending)} />
          </Form.Item>
          <Form.Item name="newPassword" label={a.newPassword} rules={[{ required: true, min: 8, message: a.newPasswordMin }, { max: 200 }]}>
            <Input.Password autoComplete="new-password" disabled={Boolean(pending)} />
          </Form.Item>
          <Form.Item name="confirmPassword" label={a.confirmPassword} dependencies={['newPassword']} rules={[
            ({ getFieldValue }) => ({
              validator: (_, value) => value === getFieldValue('newPassword') ? Promise.resolve() : Promise.reject(new Error(a.passwordMismatch)),
            }),
          ]}>
            <Input.Password autoComplete="new-password" disabled={Boolean(pending)} />
          </Form.Item>
          <Flex gap={8} vertical>
            <Button type="primary" htmlType="submit" loading={pending === 'save'} disabled={pending === 'logout'}>{t.common.save}</Button>
            <Button type="text" loading={pending === 'logout'} disabled={pending === 'save'} onClick={() => void submit()}>{t.layout.logout}</Button>
          </Flex>
        </Form>
      </Card>
    </Flex>
  );
}
