import { sql } from 'drizzle-orm';
import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { users } from '../db/schema.js';

export const identityProviders = pgTable('identity_providers', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  slug: text().notNull().unique(),
  name: text().notNull(),
  type: text().$type<'oidc'>().notNull().default('oidc'),
  issuer: text().notNull(),
  clientId: text().notNull(),
  clientSecretEnc: text(),
  scopes: text().notNull().default('openid profile email'),
  claims: jsonb().$type<{ username: string; email: string; name: string; groups: string }>().notNull()
    .default({ username: 'preferred_username', email: 'email', name: 'name', groups: 'groups' }),
  allowedEmailDomains: text().array().notNull().default(sql`ARRAY[]::text[]`),
  jitProvisioning: boolean().notNull().default(false),
  defaultRole: text().$type<'admin' | 'member'>().notNull().default('member'),
  adminGroups: text().array().notNull().default(sql`ARRAY[]::text[]`),
  requireEmailVerified: boolean().notNull().default(true),
  sessionMaxAgeSec: integer(),
  enabled: boolean().notNull().default(false),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});
export type IdentityProvider = typeof identityProviders.$inferSelect;

export const userIdentities = pgTable('user_identities', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  userId: integer().notNull().references(() => users.id, { onDelete: 'cascade' }),
  providerId: integer().notNull().references(() => identityProviders.id, { onDelete: 'cascade' }),
  subject: text().notNull(),
  email: text(),
  lastLoginAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('user_identities_provider_subject').on(t.providerId, t.subject)]);

// 只保留摘要，让 JIT 不会在解绑或删除成员后重新创建账号。
export const ssoRevokedSubjects = pgTable('sso_revoked_subjects', {
  providerId: integer().notNull().references(() => identityProviders.id, { onDelete: 'cascade' }),
  subjectHash: text().notNull(),
}, (t) => [primaryKey({ columns: [t.providerId, t.subjectHash] })]);

// Cookie 中保存协议随机数；数据库只保存摘要，用于一次性消费，阻止复制 cookie 后重放回调。
export const ssoChallenges = pgTable('sso_challenges', {
  digest: text().primaryKey(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
});
export const ssoSessions = pgTable('sso_sessions', {
  id: text().primaryKey(),
  userId: integer().notNull().references(() => users.id, { onDelete: 'cascade' }),
  providerId: integer().notNull().references(() => identityProviders.id, { onDelete: 'cascade' }),
  subject: text().notNull(),
  sid: text(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
});
export const ssoLogoutReplays = pgTable('sso_logout_replays', {
  providerId: integer().notNull().references(() => identityProviders.id, { onDelete: 'cascade' }),
  jtiHash: text().notNull(),
  expiresAt: timestamp({ withTimezone: true }).notNull(),
}, (t) => [primaryKey({ columns: [t.providerId, t.jtiHash] })]);

export const scimTokens = pgTable('scim_tokens', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  name: text().notNull(),
  providerId: integer().notNull().references(() => identityProviders.id, { onDelete: 'cascade' }),
  tokenHash: text().notNull().unique(),
  prefix: text().notNull(),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp({ withTimezone: true }),
  revokedAt: timestamp({ withTimezone: true }),
}, (t) => [index('scim_tokens_prefix').on(t.prefix)]);
export const scimUsers = pgTable('scim_users', {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  userId: integer().notNull().references(() => users.id, { onDelete: 'cascade' }),
  providerId: integer().notNull().references(() => identityProviders.id, { onDelete: 'cascade' }),
  externalId: text(),
  name: jsonb().$type<Record<string, string>>().notNull().default({}),
  emails: jsonb().$type<{ value: string; type?: string; primary?: boolean }[]>().notNull().default([]),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('scim_users_provider_external').on(t.providerId, t.externalId), uniqueIndex('scim_users_provider_user').on(t.providerId, t.userId)]);
