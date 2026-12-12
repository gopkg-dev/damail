import { z } from 'zod';
export const SCIM_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const SCIM_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
export const SCIM_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
export const SCIM_PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
export const SCIM_IDENTITY = 'urn:damail:params:scim:schemas:extension:oidc:2.0:User';
export class ScimError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 500 | 501, message: string, readonly scimType?: string) { super(message); }
}
const email = z.object({ value: z.string().email().max(320), type: z.string().max(50).optional(), primary: z.boolean().optional() });
export const scimInput = z.object({
  userName: z.string().trim().min(1).max(64),
  externalId: z.string().min(1).max(512).optional(),
  active: z.boolean().default(true),
  name: z.object({ formatted: z.string().max(500).optional(), familyName: z.string().max(200).optional(), givenName: z.string().max(200).optional(), middleName: z.string().max(200).optional(), honorificPrefix: z.string().max(100).optional(), honorificSuffix: z.string().max(100).optional() }).default({}),
  emails: z.array(email).max(100).default([]),
  [SCIM_IDENTITY]: z.object({ subject: z.string().min(1).max(512) }).optional(),
});
export type ScimInput = z.infer<typeof scimInput>;
export function parseScimUser(body: unknown, active = true) {
  const parsed = scimInput.safeParse(object(body) && body.active === undefined ? { ...body, active } : body);
  if (!parsed.success) throw new ScimError(400, parsed.error.issues[0]?.message ?? 'Invalid user', 'invalidValue');
  return parsed.data;
}
export function parseFilter(value: string | undefined) {
  if (!value) return undefined;
  if (value.length > 2048) throw new ScimError(400, 'Filter is too long', 'invalidFilter');
  const m = /^(userName|externalId)\s+eq\s+("(?:[^"\\]|\\.)*")\s*$/i.exec(value);
  if (!m) throw new ScimError(400, 'Only userName eq and externalId eq are supported', 'invalidFilter');
  try {
    const field = m[1]!.toLowerCase();
    const decoded = JSON.parse(m[2]!) as string;
    if (decoded.includes('\0') || decoded.length > (field === 'username' ? 64 : 512)) throw new Error();
    return { field, value: decoded };
  }
  catch { throw new ScimError(400, 'Invalid filter string', 'invalidFilter'); }
}
export function pagination(start?: string, count?: string) {
  if ((start !== undefined && !/^\d{1,16}$/.test(start)) || (count !== undefined && !/^\d{1,16}$/.test(count))) throw new ScimError(400, 'Invalid pagination', 'invalidValue');
  const startIndex = Math.max(1, Number(start ?? 1));
  const size = Math.min(200, Number(count ?? 100));
  if (!Number.isSafeInteger(startIndex) || !Number.isSafeInteger(size)) throw new ScimError(400, 'Invalid pagination', 'invalidValue');
  return { startIndex, count: size };
}
const object = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
/** 接受 Okta 的无 path 对象与 Entra 的大小写 op、字符串 active 和 emails 过滤路径。 */
export function applyScimPatch(current: ScimInput, body: unknown): ScimInput {
  if (!object(body) || !Array.isArray(body.schemas) || !body.schemas.includes(SCIM_PATCH) || !Array.isArray(body.Operations) || !body.Operations.length || body.Operations.length > 100) throw new ScimError(400, 'Invalid PatchOp', 'invalidSyntax');
  const result: Record<string, unknown> = structuredClone(current);
  const assign = (path: string, value: unknown, op: string) => {
    if (path.length > 1024) throw new ScimError(400, 'Attribute path is too long', 'invalidPath');
    path = path.replace(new RegExp(`^${SCIM_USER}:`, 'i'), '');
    const lower = path.toLowerCase();
    if (['active', 'username', 'externalid', 'name', 'emails'].includes(lower)) {
      const key = ({ username: 'userName', externalid: 'externalId' } as Record<string, string>)[lower] ?? lower;
      if (op === 'remove') {
        if (['active', 'userName'].includes(key)) throw new ScimError(400, 'Required attribute cannot be removed', 'mutability');
        if (key === 'externalId') delete result[key]; else result[key] = key === 'emails' ? [] : {};
      } else if (key === 'active') result.active = typeof value === 'string' && /^(true|false)$/i.test(value) ? value.toLowerCase() === 'true' : value;
      else if (key === 'emails' && op === 'add' && Array.isArray(value) && Array.isArray(result.emails)) result.emails = [...result.emails, ...value];
      else result[key] = value;
      if (key === 'emails' && (!Array.isArray(result.emails) || result.emails.length > 100 || !result.emails.every(object))) throw new ScimError(400, 'Invalid emails', 'invalidValue');
      if (key === 'name' && !object(result.name)) throw new ScimError(400, 'Invalid name', 'invalidValue');
      return;
    }
    const name = /^name\.(formatted|familyName|givenName|middleName|honorificPrefix|honorificSuffix)$/i.exec(path);
    if (name) {
      const key = ['formatted', 'familyName', 'givenName', 'middleName', 'honorificPrefix', 'honorificSuffix'].find((k) => k.toLowerCase() === name[1]!.toLowerCase())!;
      const names = result.name as Record<string, unknown>;
      if (op === 'remove') delete names[key]; else names[key] = value;
      return;
    }
    const emails = /^emails(?:\[(type|primary)\s+eq\s+("(?:[^"\\]|\\.)*"|true|false)\])?(?:\.(value|type|primary))?$/i.exec(path);
    if (emails) {
      const list = result.emails as Array<Record<string, unknown>>;
      const field = emails[1]?.toLowerCase();
      const expected = emails[2] ? JSON.parse(emails[2]) : undefined;
      const sub = emails[3]?.toLowerCase();
      const matching = list.filter((e) => !field || (typeof e[field] === 'string' && typeof expected === 'string' ? e[field].toLowerCase() === expected.toLowerCase() : e[field] === expected));
      if (!matching.length && op !== 'remove' && field) { const added = { [field]: expected }; list.push(added); matching.push(added); }
      for (const entry of matching) {
        if (sub) { if (op === 'remove') delete entry[sub]; else entry[sub] = value; }
        else if (op === 'remove') list.splice(list.indexOf(entry), 1);
        else {
          const update = Array.isArray(value) && value.length === 1 ? value[0] : value;
          if (!object(update)) throw new ScimError(400, 'Expected email object', 'invalidValue');
          for (const key of ['value', 'type', 'primary']) if (Object.hasOwn(update, key)) entry[key] = update[key];
        }
      }
      if (list.length > 100) throw new ScimError(400, 'Invalid emails', 'invalidValue');
      return;
    }
    if (path === SCIM_IDENTITY || path === `${SCIM_IDENTITY}:subject`) {
      if (op === 'remove') throw new ScimError(400, 'Use identity management to unlink', 'mutability');
      result[SCIM_IDENTITY] = path.endsWith(':subject') ? { subject: value } : value;
      return;
    }
    throw new ScimError(400, 'Unsupported attribute path', 'invalidPath');
  };
  for (const item of body.Operations) {
    if (!object(item) || typeof item.op !== 'string' || !['add', 'replace', 'remove'].includes(item.op.toLowerCase())) throw new ScimError(400, 'Invalid operation', 'invalidSyntax');
    const op = item.op.toLowerCase();
    if (item.path === undefined) {
      if (op === 'remove' || !object(item.value)) throw new ScimError(400, 'Expected object value', 'invalidValue');
      for (const [key, value] of Object.entries(item.value)) assign(key, value, op);
    } else if (typeof item.path === 'string') assign(item.path, item.value, op);
    else throw new ScimError(400, 'Invalid path', 'invalidPath');
  }
  return parseScimUser(result);
}
const attribute = (name: string, type: string, required = false, multiValued = false) => ({ name, type, multiValued, required, caseExact: false, mutability: 'readWrite', returned: 'default', uniqueness: name === 'userName' ? 'server' : 'none' });
export const userSchema = { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'], id: SCIM_USER, name: 'User', description: 'DaMail user', attributes: [
  attribute('userName', 'string', true), attribute('externalId', 'string'), attribute('active', 'boolean'),
  { ...attribute('name', 'complex'), subAttributes: ['formatted', 'familyName', 'givenName', 'middleName', 'honorificPrefix', 'honorificSuffix'].map((n) => attribute(n, 'string')) },
  { ...attribute('emails', 'complex', false, true), subAttributes: [attribute('value', 'string'), attribute('type', 'string'), attribute('primary', 'boolean')] },
] };
export const identitySchema = { schemas: userSchema.schemas, id: SCIM_IDENTITY, name: 'OIDC identity', description: 'Explicit OIDC subject; never inferred from email or externalId', attributes: [attribute('subject', 'string')] };
