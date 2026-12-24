import { z } from 'zod';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

// 只引用已保存的渠道，密钥和请求头仍由渠道管理。
export const analysisModelInput = z.object({
  channelId: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(200),
  effort: z.enum(EFFORTS),
});
export type AnalysisModel = z.infer<typeof analysisModelInput>;
