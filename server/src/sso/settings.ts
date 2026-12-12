import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index.js';
import type { Tx } from './users.js';
import { settings } from '../db/schema.js';
export const ssoPolicyInput = z.object({ disableMemberPassword: z.boolean().default(false), scimHardDelete: z.boolean().default(false) });
export type SsoPolicy = z.infer<typeof ssoPolicyInput>;
export async function getSsoPolicy(client: typeof db | Tx = db): Promise<SsoPolicy> {
  const row = await client.query.settings.findFirst({ where: eq(settings.key, 'sso_policy') });
  return ssoPolicyInput.parse(row?.value ?? {});
}
export async function saveSsoPolicy(input: unknown, client: typeof db | Tx = db) {
  const value = ssoPolicyInput.parse(input);
  await client.insert(settings).values({ key: 'sso_policy', value }).onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
  return value;
}
export const hasPassword = (user: { passwordHash: string }) => /^scrypt\$[^$]+\$[^$]+$/.test(user.passwordHash);
export async function passwordLoginAllowed(user: { role: string; passwordHash: string }, client: typeof db | Tx = db) {
  return hasPassword(user) && (user.role === 'admin' || !(await getSsoPolicy(client)).disableMemberPassword);
}
