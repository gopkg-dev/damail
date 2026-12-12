import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { auditLogs, users } from '../db/schema.js';
import { L, withLocale } from '../i18n/context.js';
import { revokeMemberCredentials } from '../services/member-credentials.js';
import { publishMemberEvent } from '../services/member-events.js';
import { userLock, type Tx } from '../services/member-lock.js';
import { ssoSessions, userIdentities } from '../sso/schema.js';

type Options = { write?: (text: string) => void; error?: (text: string) => void; locale?: string; closeDatabase?: boolean };
const commands = ['list', 'recover', 'protect', 'unprotect'] as const;
type Command = typeof commands[number];
const usage = 'node dist/index.js admin list | recover <username> [--keep-credentials] | protect <username> | unprotect <username>';

const exitCodes: Record<string, number> = {
  invalid_arguments: 2,
  user_not_found: 3,
  break_glass_admin_required: 4,
  break_glass_password_required: 4,
  last_admin: 4,
};

/** 可直接测试的入口；进程模式完成迁移、审计和输出后关闭数据库。 */
export async function runAdminCli(args: string[], options: Options = {}): Promise<number> {
  const write = options.write ?? console.log;
  const error = options.error ?? console.error;
  const locale = options.locale ?? process.env.LC_ALL ?? process.env.LC_MESSAGES ?? process.env.LANG ?? 'zh-CN';
  const language = /^en(?:[-_.]|$)/i.test(locale) ? 'en' : 'zh-CN';
  const l = (zh: string, en: string) => withLocale(language, () => L(zh, en));
  const positional = args.filter((arg) => arg !== '--json');
  const json = positional.length !== args.length;
  const writeJson = (value: object) => write(JSON.stringify(value));
  const command: Command | undefined = commands.find((value) => value === positional[0]);
  const username = positional[1]?.trim();
  const keepCredentials = command === 'recover' && positional[2] === '--keep-credentials';
  const validFlags = args.length - positional.length <= 1;
  if (validFlags && positional.length === 1 && ['help', '--help'].includes(positional[0]!)) {
    const help = [
      'node dist/index.js admin <command> [--json]',
      l('  list                                  列出管理员', '  list                                  List administrators'),
      l('  recover <username> [--keep-credentials]  恢复或创建管理员并签发一次性显示的临时密码', '  recover <username> [--keep-credentials]  Recover or create an admin and display a temporary password once'),
      l('  protect <username>                    启用应急保护', '  protect <username>                    Enable break-glass protection'),
      l('  unprotect <username>                  解除应急保护', '  unprotect <username>                  Remove break-glass protection'),
      l('  help | --help                         显示帮助', '  help | --help                         Show this help'),
      l('--keep-credentials 保留 API Key 和 OAuth 授权；旧会话仍会失效。', '--keep-credentials retains API keys and OAuth grants. Existing sessions still expire.'),
      l('--json 将单个 JSON 对象写入 stdout，提示写入 stderr。', '--json writes one JSON object to stdout and diagnostics to stderr.'),
      l('退出码（--json）：0 成功，1 其他错误，2 参数错误，3 用户不存在，4 违反保护规则。', 'Exit codes (--json): 0 success, 1 other error, 2 invalid arguments, 3 user not found, 4 protection rule violated.'),
      l('文本模式沿用原退出码：0 成功，1 失败。', 'Text mode uses the original exit codes: 0 success, 1 failure.'),
    ].join('\n');
    if (json) writeJson({ usage: help });
    else write(help);
    return 0;
  }

  const messages: Record<string, string> = {
    invalid_arguments: l('参数错误。密码只能由程序生成，不能通过参数传入。', 'Invalid arguments. Passwords must be generated, never supplied as arguments.'),
    user_not_found: l('用户不存在，请先运行 admin recover。', 'User not found. Run admin recover first.'),
    break_glass_admin_required: l('只有管理员可以标记为应急账户。', 'Only administrators can be protected.'),
    break_glass_password_required: l('需要已启用且有本地密码的管理员，请先运行 admin recover。', 'An active administrator with a local password is required. Run admin recover first.'),
    last_admin: l('必须保留至少一位已启用的管理员。', 'At least one administrator must remain active.'),
    operation_failed: l('操作失败，请检查数据库连接与迁移状态。', 'Operation failed. Check the database connection and migrations.'),
  };
  function fail(code: string) {
    const message = messages[code] ?? messages.operation_failed!;
    error(message);
    error(usage);
    if (json) writeJson({ error: code, message });
    return json ? exitCodes[code] ?? 1 : 1;
  }

  const valid = validFlags && command && (command === 'list' ? positional.length === 1 :
    username && username.length <= 64 && !/[\u0000-\u001f\u007f]/.test(username) && !username.startsWith('-') && positional.length === (keepCredentials ? 3 : 2));
  if (json && !valid) return fail('invalid_arguments');

  let database: typeof import('../db/index.js') | undefined;
  let operations: typeof import('./operations.js') | undefined;
  let migrated = false;
  try {
    database = await import('../db/index.js');
    operations = await import('./operations.js');
    const { db } = database;
    const { AdminOperationError, setBreakGlass } = operations;
    await database.runMigrations();
    migrated = true;
    if (!valid) throw new AdminOperationError('invalid_arguments');
    const record = (tx: Tx, userId?: number, detail?: Record<string, unknown>) => tx.insert(auditLogs).values({
      actor: 'cli', action: `admin.cli_${command}`, source: 'system', status: 200,
      target: userId ? `user:${userId}` : undefined, detail,
    });
    if (command === 'list') {
      const rows = await db.transaction(async (tx) => {
        await userLock(tx);
        const rows = await tx.select({
          id: users.id, username: users.username, disabledAt: users.disabledAt, breakGlass: users.breakGlass,
        }).from(users).where(eq(users.role, 'admin')).orderBy(users.id);
        await record(tx, undefined, { count: rows.length });
        const identities = await tx.select({ userId: userIdentities.userId }).from(userIdentities);
        const bound = new Set(identities.map((identity) => identity.userId));
        return rows.map((row) => ({ ...row, sso: bound.has(row.id) }));
      });
      if (json) {
        writeJson({ admins: rows.map(({ username, disabledAt, breakGlass, sso }) => ({ username, disabled: Boolean(disabledAt), breakGlass, sso })) });
        return 0;
      }
      write(l('用户名\t已停用\t应急管理员\t绑定 SSO', 'Username\tDisabled\tBreak-glass\tSSO bound'));
      const yes = l('是', 'yes'), no = l('否', 'no');
      for (const row of rows) write(`${JSON.stringify(row.username)}\t${row.disabledAt ? yes : no}\t${row.breakGlass ? yes : no}\t${row.sso ? yes : no}`);
      return 0;
    }
    // 密码仅在内存生成，不接受参数，不写入审计；事务提交后只输出一次。
    const password = command === 'recover' ? randomBytes(32).toString('hex') : undefined;
    const passwordHash = password ? await (await import('../lib/crypto.js')).hashPassword(password) : undefined;
    const created = await db.transaction(async (tx) => {
      await userLock(tx);
      // 与网页首次初始化串行化，零用户救援不会生成第二套初始化数据。
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('damail:setup'))`);
      const existing = await tx.query.users.findFirst({ where: eq(users.username, username!) });
      if (command === 'recover') {
        const data = { passwordHash: passwordHash!, role: 'admin' as const, disabledAt: null, mustChangePassword: true };
        const [user] = existing
          ? await tx.update(users).set({ ...data, sessionEpoch: sql`${users.sessionEpoch} + 1` }).where(eq(users.id, existing.id)).returning()
          : await tx.insert(users).values({ ...data, username: username!, sessionEpoch: 1 }).returning();
        if (!keepCredentials) await revokeMemberCredentials(tx, user!.id, 'password_reset');
        else await tx.delete(ssoSessions).where(eq(ssoSessions.userId, user!.id));
        // 兼容无用户的旧库：救援首次管理员后也认领旧数据。
        if (!existing && await tx.$count(users) === 1) {
          const { claimLegacy } = await import('../services/claim-legacy.js');
          await claimLegacy(tx, user!.id);
        }
        if (existing) {
          const { recordSecurityEvent } = await import('../services/security-events.js');
          await recordSecurityEvent(tx, existing.id, 'cli', 'password_reset');
          if (existing.disabledAt) await recordSecurityEvent(tx, existing.id, 'cli', 'enabled');
        } else if (await tx.$count(users) > 1) {
          const { initializeMember } = await import('../services/member-defaults.js');
          await initializeMember(tx, user!.id);
        }
        await record(tx, user!.id, { created: !existing, keepCredentials });
        await publishMemberEvent(tx, 'recover', user!.id);
        return !existing;
      } else {
        if (!existing) throw new AdminOperationError('user_not_found', 404);
        await setBreakGlass(tx, existing.id, command === 'protect');
        await record(tx, existing.id);
        return false;
      }
    });
    const notice = json ? error : write;
    if (password) {
      notice(l('救援完成。临时密码仅显示这一次；登录后必须修改密码：', 'Recovery complete. This temporary password is shown only once; change it after sign-in:'));
      if (json) writeJson({ username, created, temporaryPassword: password, credentialsRevoked: !keepCredentials });
      else write(password);
      notice(keepCredentials
        ? l('已保留 API Key 和 OAuth 授权；完成改密后恢复可用。', 'API keys and OAuth grants were kept; they become usable after the password change.')
        : l('已吊销 API Key 和 OAuth 授权，旧会话已失效。', 'API keys and OAuth grants were revoked; old sessions are invalid.'));
    } else {
      const breakGlass = command === 'protect';
      if (json) writeJson({ username, breakGlass });
      notice(breakGlass ? l('已标记为应急管理员。', 'Break-glass protection enabled.') : l('已解除应急管理员保护。', 'Break-glass protection removed.'));
    }
    return 0;
  } catch (err) {
    // 数据库错误可能携带 SQL 参数，只记录稳定错误码。
    const code = operations && err instanceof operations.AdminOperationError ? err.message : 'operation_failed';
    if (migrated) await database!.db.insert(auditLogs).values({ actor: 'cli', action: `admin.cli_${command ?? 'invalid'}`, source: 'system', status: 400, detail: { error: code } }).catch(() => {});
    return fail(code);
  } finally {
    if (options.closeDatabase) await database?.pool.end();
  }
}
