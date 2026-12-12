import { Typography } from 'antd';
import { Changelog } from '../../components/Changelog';
import { SettingsPage } from '../../components/SettingsPage';
import { UpdateCheck } from '../../components/UpdateCheck';
import { t } from '../../i18n';

/** 设置 · 关于 · 更新日志 */
export function ChangelogPage({ isAdmin }: { isAdmin: boolean }) {
  return (
    <SettingsPage title={t.about.changelogTitle} description={t.about.changelogDesc}>
      {isAdmin ? <UpdateCheck /> : (
        <Typography.Paragraph type="secondary">{t.about.checkUpdates} · {t.common.managedByAdmin}</Typography.Paragraph>
      )}
      <Changelog />
    </SettingsPage>
  );
}
