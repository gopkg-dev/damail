import { Hono } from 'hono';
import { requireAdmin, requireSession, type AppEnv } from '../auth/index.js';
import { DEFAULT_PACK, SIGNAL_CODES } from '../lib/phishing-rules.js';
import { getAiConfig } from '../services/ai.js';
import { getSecuritySettings, saveSecuritySettings } from '../services/security.js';

/** 内置规则包里管理员可以覆盖的部分，设置页用来显示默认值 */
function defaults() {
  return {
    version: DEFAULT_PACK.version,
    thresholds: DEFAULT_PACK.thresholds,
    weights: DEFAULT_PACK.weights,
    credentialWeights: DEFAULT_PACK.credentialWeights,
    weakSignals: DEFAULT_PACK.weakSignals,
    signals: SIGNAL_CODES,
    // 只读展示：常被冒充的品牌和它们的官方域名
    brands: DEFAULT_PACK.brands.map(({ key, label, domains }) => ({ key, label, domains })),
  };
}

/** AI 判断依赖邮件分析：设置页据此提示先去配置模型、打开自动分析 */
async function aiStatus() {
  const c = await getAiConfig();
  return { ready: c.enabled && !!c.channelId && !!c.model, analysisEnabled: c.analysisEnabled };
}

const payload = async (settings: Awaited<ReturnType<typeof getSecuritySettings>>) => ({ settings, defaults: defaults(), ai: await aiStatus() });

export const securityAdminRoutes = new Hono<AppEnv>()
  .use(requireSession())
  .get('/security/settings', requireAdmin(), async (c) => c.json(await payload(await getSecuritySettings())))
  // PUT 整体替换（没给的字段恢复默认）
  .put('/security/settings', requireAdmin(), async (c) => c.json(await payload(await saveSecuritySettings(await c.req.json()))))
  // PATCH 只改给出的字段：检测方式、检测规则、品牌规则、信任名单分在不同页面，各自保存互不覆盖
  .patch('/security/settings', requireAdmin(), async (c) => c.json(await payload(await saveSecuritySettings(await c.req.json(), 'patch'))));
