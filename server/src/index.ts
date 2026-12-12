import { pathToFileURL } from 'node:url';

/** 按参数分派；动态导入让生产单文件包的 CLI 分支不初始化 HTTP 或后台任务。 */
export async function main(args = process.argv.slice(2)) {
  if (args[0] === 'admin') {
    const { runAdminCli } = await import('./admin/cli.js');
    return runAdminCli(args.slice(1), { closeDatabase: true });
  }
  await import('./http.js');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
