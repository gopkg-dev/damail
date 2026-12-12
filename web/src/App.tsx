import { publishIdentity } from './lib/liveSession';
import { SsoSettingsPage, ScimSettingsPage } from './pages/settings/SsoPages';
import { SsoIdentitiesPage } from './components/SsoIdentities';
import { useQuery } from '@tanstack/react-query';
import { Alert, Flex, Spin } from 'antd';
import { useEffect, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router';
import { getAuthStatus } from './api';
import { getLocale, isLocale, setLocale, t } from './i18n';
import { AppLayout } from './components/AppLayout';
import { SettingsPage } from './components/SettingsPage';
import { AuthPage } from './pages/AuthPage';
import { RequiredPasswordPage } from './pages/auth/RequiredPasswordPage';
import { DashboardPage } from './pages/DashboardPage';
import { MailPage } from './pages/MailPage';
import { OAuthResultPage } from './pages/OAuthResultPage';
import { OutboxPage } from './pages/OutboxPage';
import { OverviewPage } from './pages/OverviewPage';
import { ReportsPage } from './pages/ReportsPage';
import { ContactsPage } from './pages/ContactsPage';
import { SubscriptionsPage } from './pages/SubscriptionsPage';
import { AboutPage } from './pages/settings/AboutPage';
import { ChangelogPage } from './pages/settings/ChangelogPage';
import { AccountsPage } from './pages/settings/AccountsPage';
import { AppearancePage } from './pages/settings/AppearancePage';
import { LanguagePage } from './pages/settings/LanguagePage';
import { MembersPage } from './pages/settings/MembersPage';
import { OAuthAppsPage } from './pages/settings/OAuthAppsPage';
import { ProxiesPage } from './pages/settings/ProxiesPage';
import { SecurityBrandsPage } from './pages/ai/security/BrandsPage';
import { SecurityModePage } from './pages/ai/security/ModePage';
import { SecurityRulesPage } from './pages/ai/security/RulesPage';
import { SecurityTrustedPage } from './pages/ai/security/TrustedPage';
import { ApiKeysPage } from './pages/settings/ApiKeysPage';
import { McpConnectPage } from './pages/settings/McpConnectPage';
import { McpAuthorizationsPage, McpOAuthSettingsPage } from './pages/settings/McpOAuthPages';
import { AuditLogsPage } from './pages/settings/AuditLogsPage';
import { AiSettingsPage } from './pages/ai/AiSettingsPage';
import { AiRequestsPage, AiStatsPage } from './pages/ai/AiUsage';
import { AnalysisPage } from './pages/ai/AnalysisPage';
import { LabelsPage } from './pages/ai/LabelsPage';
import { PromptsPage } from './pages/ai/PromptsPage';
import { ChannelsPage } from './pages/ai/ChannelsPage';
import { DeliveriesPage } from './pages/notify/DeliveriesPage';
import { RulesPage } from './pages/ai/RulesPage';

export function App() {
  const status = useQuery({ queryKey: ['auth'], queryFn: getAuthStatus });
  const userId = status.data?.user?.id;
  useEffect(() => {
    if (userId !== undefined) publishIdentity(userId);
  }, [userId]);
  // 登录后以账号保存的语言为准（换了设备或在别处改过）
  const saved = status.data?.user?.locale;
  useEffect(() => {
    if (isLocale(saved) && saved !== getLocale()) setLocale(saved);
  }, [saved]);
  const { pathname } = useLocation();

  if (status.isPending) {
    return (
      <Flex align="center" justify="center" style={{ height: '100%' }}>
        <Spin size="large" />
      </Flex>
    );
  }
  if (status.data?.mustChangePassword) return <RequiredPasswordPage />;
  // 授权结果页允许匿名打开，「登录已过期」这类错误也要能看到。
  if (pathname === '/oauth/result') return <OAuthResultPage />;
  const user = status.data?.user;
  if (!user) return <AuthPage mode={status.data?.needsSetup ? 'setup' : 'login'} />;

  const isAdmin = user.role === 'admin';
  const adminPage = (title: string, page: ReactNode) => isAdmin ? page : (
    <SettingsPage title={title}>
      <Alert type="info" showIcon title={t.common.managedByAdmin} />
    </SettingsPage>
  );

  return (
    <Routes>
      {/* AI 相关页面原来在设置下，旧地址（书签等）跳到新位置；放在布局外，免得侧栏把旧地址记成「设置」上次打开的页面 */}
      <Route path="/settings/ai" element={<Navigate to="/ai/models" replace />} />
      <Route path="/settings/analysis" element={<Navigate to="/ai/analysis" replace />} />
      <Route path="/settings/channels" element={<Navigate to="/notify/channels" replace />} />
      <Route path="/ai/channels" element={<Navigate to="/notify/channels" replace />} />
      <Route path="/settings/rules" element={<Navigate to="/ai/rules" replace />} />
      <Route path="/settings/audit" element={<Navigate to="/audit" replace />} />
      <Route element={<AppLayout userId={user.id} username={user.username} isAdmin={isAdmin} />}>
        <Route path="/" element={<OverviewPage username={user.username} />} />
        <Route path="/mail" element={<MailPage />} />
        <Route path="/outbox" element={<OutboxPage />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/subscriptions" element={<SubscriptionsPage />} />
        <Route path="/contacts" element={<ContactsPage />} />
        <Route path="/reports" element={<ReportsPage />} />
        <Route path="/reports/:id" element={<ReportsPage />} />
        <Route path="/settings/appearance" element={<AppearancePage userId={user.id} />} />
        <Route path="/settings/language" element={<LanguagePage />} />
        <Route path="/settings/members" element={isAdmin ? <MembersPage currentUserId={user.id} /> : <Navigate to="/settings/accounts" replace />} />
        <Route path="/settings/sso" element={adminPage(t.sso.title, <SsoSettingsPage />)} />
        <Route path="/settings/scim" element={adminPage(t.sso.scimTitle, <ScimSettingsPage />)} />
        <Route path="/settings/identities" element={<SsoIdentitiesPage />} />
        <Route path="/settings/accounts" element={<AccountsPage isAdmin={isAdmin} />} />
        <Route path="/settings/oauth" element={adminPage(t.oauthApps.title, <OAuthAppsPage />)} />
        <Route path="/settings/proxies" element={<ProxiesPage isAdmin={isAdmin} />} />
        <Route path="/settings/mcp" element={<McpConnectPage isAdmin={isAdmin} />} />
        <Route path="/settings/api" element={<ApiKeysPage />} />
        <Route path="/settings/mcp-oauth" element={adminPage(t.mcpOAuth.settingsTitle, <McpOAuthSettingsPage />)} />
        <Route path="/settings/mcp-authorizations" element={<McpAuthorizationsPage isAdmin={isAdmin} />} />
        <Route path="/settings/about" element={<AboutPage isAdmin={isAdmin} />} />
        <Route path="/settings/changelog" element={<ChangelogPage isAdmin={isAdmin} />} />
        <Route path="/audit" element={<AuditLogsPage isAdmin={isAdmin} />} />
        <Route path="/ai/models" element={adminPage(t.aiSettings.title, <AiSettingsPage />)} />
        <Route path="/ai/analysis" element={<AnalysisPage isAdmin={isAdmin} />} />
        <Route path="/ai/labels" element={<LabelsPage />} />
        <Route path="/ai/prompts" element={<PromptsPage />} />
        <Route path="/ai/rules" element={<RulesPage isAdmin={isAdmin} />} />
        <Route path="/ai/requests" element={<AiRequestsPage isAdmin={isAdmin} />} />
        <Route path="/ai/stats" element={<AiStatsPage isAdmin={isAdmin} />} />
        <Route path="/security" element={adminPage(t.security.page.modeTitle, <SecurityModePage />)} />
        <Route path="/security/rules" element={adminPage(t.security.page.rulesTitle, <SecurityRulesPage />)} />
        <Route path="/security/brands" element={adminPage(t.security.page.brandsTitle, <SecurityBrandsPage />)} />
        <Route path="/security/trusted" element={adminPage(t.security.page.trustedTitle, <SecurityTrustedPage />)} />
        <Route path="/notify/channels" element={<ChannelsPage />} />
        <Route path="/notify/deliveries" element={<DeliveriesPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
