#!/usr/bin/env node
/**
 * 单端口启动：数据服务同时托管前端构建产物，一个地址搞定。
 *   http://127.0.0.1:7311/
 *
 * 为什么需要它：vite dev（5273）和接口（7311）是两个进程、两个端口，
 * 任何一个没起来页面就打不开；日常使用只需要这一个。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = resolve(ROOT, 'data-service');
const WEB = resolve(ROOT, 'web');
const DIST = resolve(WEB, 'dist');
const DB = resolve(DATA, 'data', 'library.db');
const NODE = process.execPath;

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`[serve] 失败：${cmd} ${args.join(' ')}（exit ${r.status}）`);
    process.exit(r.status ?? 1);
  }
}

if (!existsSync(DB)) {
  // 2026-12-11：不再自动塞 seed 快照（那是开发者的 785 首库，不是新用户的）。
  // 真新用户第一次打开应该看到空库引导卡片，自己选导入方式。
  // 要带快照演示的：node data-service/src/importer.ts --seed 后再跑这里。
  console.log('[serve] 库不存在 → 全新空库。前端会显示首用引导卡片（联网搜索 / 导入歌单 / 本地文件夹）。');
  console.log('[serve] 想要示例库：node data-service/src/importer.ts --seed');
}

if (!existsSync(resolve(DIST, 'index.html'))) {
  console.log('[serve] 还没有前端构建产物，先构建一次…');
  run(NODE, ['node_modules/vite/bin/vite.js', 'build'], WEB);
}

console.log('[serve] 启动 http://127.0.0.1:7311/');
const child = spawn(NODE, ['src/server.ts'], {
  cwd: DATA,
  stdio: 'inherit',
  env: { ...process.env, ECHOSODA_WEB_DIR: DIST },
});
child.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
