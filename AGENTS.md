# DaMail 开发约定

## 仓库结构

- `server/` 是 Hono、Drizzle ORM 和 PostgreSQL 服务端。`src/auth/` 处理认证与邮箱范围，`src/sso/` 处理 OIDC 和 SCIM，`src/oauth/` 处理 MCP OAuth，`src/admin/` 提供应急 CLI，`src/sync/` 和 `src/services/` 负责邮件同步与后台任务。迁移和集成测试分别在 `server/drizzle/`、`server/test/`。
- `web/` 是 React、Ant Design、TanStack Query 和 Vite 网页应用。生产镜像由服务端托管静态文件。
- `website/` 是独立的 pnpm 工作区，使用 Astro Starlight 构建 `damail.app`。英文文档在 `website/src/content/docs/docs/`，中文在 `website/src/content/docs/zh/docs/`。

## 环境与命令

使用 Node.js 22+、pnpm 和 Docker。从仓库根目录运行：

```sh
cp .env.example .env
docker compose -f docker-compose.dev.yml -p damail-dev up -d
pnpm install --frozen-lockfile
pnpm dev
```

开发 Compose 提供 PostgreSQL 和 GreenMail。网页默认端口为 `5180`，服务端为 `8787`。服务端集成测试读取 `TEST_DATABASE_URL`，默认 `postgres://damail:damail@127.0.0.1:55434/damail_test`。测试会重建库内的 schema。使用隔离、可清空且名称含 `test` 的数据库。

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm -C server typecheck
pnpm -C server test
pnpm -C server build
pnpm -C web typecheck
pnpm -C web build
pnpm -C website install --frozen-lockfile
pnpm -C website build
```

单跑服务端测试时，从 `server/` 执行 `node --import tsx --test test/x.test.ts`，替换成实际文件名。多个集成测试文件共享测试库时，使用默认 test 脚本串行运行。

## 迁移与代码

- 修改 Drizzle schema 后执行 `pnpm -C server db:generate`（`drizzle-kit generate`）。审阅生成的 SQL 和元数据，按需手写数据回填、约束和顺序调整。迁移 SQL 及 `server/drizzle/meta/_journal.json` 中的条目一起提交，保留生成的 snapshot。已发布的迁移追加修复，保留原文件。
- 服务端启动和管理员 CLI 执行数据库操作前会自动运行迁移。验证空库安装和已有数据升级，检查历史数据、凭据及归属是否仍可用。
- 代码注释用中文。新增界面文案、错误提示和面向用户的消息使用 `t()` 或 `L()`，中英双语同步更新。
- 沿用现有配置入口，不新增环境变量。非必要不新增依赖。更新用户可见行为时同步维护双语文档。
- `.env`、真实邮箱凭据、令牌和测试数据库转储不得提交。

## 多租户安全不变量

- [ ] 在认证层用 `resolveScope` 将授权转换为具体邮箱 ID。业务查询使用 `Scope.accountIds` 等显式范围，不把 `null` 当成全部邮箱。
- [ ] 新表应直接带所有者（如 `user_id`），或通过 `account_id` 关联到邮箱所有者。确属共享的实例配置按实例级权限管理。
- [ ] 访问其他所有者的资源统一返回 `404`。管理员角色也不能扩大邮件访问范围。
- [ ] 邮箱后台任务使用 `withAccountOwner` 等现有入口按邮箱所有者执行。个人任务使用所属用户的范围和语言。
- [ ] 停用、重新启用和删除成员复用 `server/src/sso/lifecycle.ts` 的生命周期函数，联动凭据、会话连接、数据清理和同步状态。
- [ ] 跨进程失效通知沿用 PostgreSQL `LISTEN/NOTIFY`。CLI 的救援和应急保护事件走 `damail_member_events`，邮箱范围缓存仍由单应用进程管理。
- [ ] 实例级接口加 `requireAdmin()`。成员和身份管理还要使用 `requireSession()`。
- [ ] 新接口补跨租户越权测试，覆盖资源 ID 被其他用户或管理员持有时的拒绝行为。

## 提交与 PR

提交标题遵循 Conventional Commits，如 `feat: 增加多用户数据隔离` 或 `fix(sync): 修正同步恢复`。主题简洁，有关联 issue 时在末尾加 `#编号`。较大变更先在 issue 讨论，PR 说明改动、关联 issue、验证命令和涉及的数据迁移。
