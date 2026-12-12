/**
 * 本地开发脚本：创建 / 救援管理员，密码由程序生成。
 * 用法：pnpm --filter server exec tsx --env-file=../.env scripts/create-admin.ts <用户名>
 * 生产环境请使用 node dist/index.js admin recover <用户名>。
 */
import { runAdminCli } from '../src/admin/cli.js';
import { pool } from '../src/db/index.js';

try { process.exitCode = await runAdminCli(['recover', ...process.argv.slice(2)]); }
finally { await pool.end(); }
