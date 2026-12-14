#!/usr/bin/env node
/**
 * EchoSoda 启动器 / 自更新落地进程（给「发给别人」的那份用的入口）。
 *
 * 为什么需要一个进程外面的人来干这活：
 *   数据服务自己没法把「自己的源码」换掉再把自己拉起来——文件在运行中被占用、进程死了没人接手。
 *   所以这里当一个壳：它盯着 `.update/pending.json`，看到了就
 *     ① 停掉数据服务 → ② 备份被替换的文件到 `.update/prev/<版本>/` → ③ 搬新文件 → ④ 起服务 → ⑤ 探 /api/health
 *   起来就记 ok；起不来就整批回滚再起旧版（不会留下一堆半新半旧的文件）。
 *
 * 用法：
 *   node tools/start.mjs                 # 正常启动（跟 tools/serve.mjs 一样是单端口 7311）
 *   node tools/start.mjs --port 7400     # 换端口
 *   node tools/start.mjs --rollback      # 手动退回上一次更新前的文件
 *   node tools/start.mjs --no-restart-on-crash   崩溃后不自动重拉（调试用）
 *
 * 环境变量：
 *   ECHOSODA_PORT             端口（默认 7311）
 *   ECHOSODA_UPDATE_URL       更新通道（最新清单 latest.json 所在目录）
 *   ECHOSODA_UPDATE_AUTOCHECK 1 = 每 6 小时自动检查一次
 *   ECHOSODA_UPDATE_AUTOAPPLY 1 = 检查到就自动下载并重启（配合上一条用）
 */
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = join(ROOT, 'data-service');
const WEB_DIST = join(ROOT, 'web', 'dist');
const UDP = join(ROOT, '.update');
const PENDING = join(UDP, 'pending.json');
const STATE = join(UDP, 'state.json');
const NODE = process.execPath;

const argv = process.argv.slice(2);
const argOf = (name, fb) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fb;
};
const PORT = String(argOf('--port', process.env.ECHOSODA_PORT || '7311'));
const HOST = process.env.ECHOSODA_HOST || '127.0.0.1';
const log = (...a) => console.log(`[start ${new Date().toTimeString().slice(0, 8)}]`, ...a);

/* ------------------------------- 小工具 ------------------------------- */

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 等 /api/health 通。
 * watch 传了子进程就额外盯着它：子进程自己先退出了说明新代码直接崩了，不用傻等 30 秒。
 */
async function healthy(timeoutMs = 30_000, watch = null) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (watch && watch.exitCode !== null) return null;
    try {
      const res = await fetch(`http://${HOST}:${PORT}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return await res.json();
    } catch {
      /* 还没起来 */
    }
    await sleep(400);
  }
  return null;
}

/* ------------------------------ 更新落地 ------------------------------ */

const ALLOWED_PREFIXES = ['web/dist/', 'data-service/src/', 'data-service/seed/', 'docs/'];
/** 一律按小写比对（清单里的 README.md 之类大写条目也要认） */
const ALLOWED_EXACT = new Set(
  ['package.json', 'data-service/package.json', 'tools/start.mjs', 'tools/serve.mjs', 'tools/release.mjs', 'README.md'].map((p) =>
    p.toLowerCase()
  )
);
const PROTECTED_LOWER = [
  'data-service/data',
  'data-service/.cache',
  '.cache',
  '.update',
  'tools/mihomo',
  'runtime',
  'node_modules',
  'web/node_modules',
  'data-service/node_modules',
  'update.config.json',
];

function assertSafeRel(rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('\0') || /^[a-zA-Z]:/.test(clean)) throw new Error(`非法路径：${rel}`);
  const parts = clean.split('/');
  if (parts.includes('..') || parts.includes('.')) throw new Error(`越界路径：${rel}`);
  const lower = clean.toLowerCase();
  for (const p of PROTECTED_LOWER) {
    if (lower === p || lower.startsWith(`${p}/`)) throw new Error(`拒绝覆盖受保护路径：${clean}`);
  }
  const ok = ALLOWED_EXACT.has(lower) || ALLOWED_PREFIXES.some((prefix) => lower.startsWith(prefix));
  if (!ok) throw new Error(`路径不在更新白名单内：${clean}`);
  return clean;
}

/** 把 stage 里的文件搬到应用根：逐个校验白名单 + 先备份到 .update/prev/<版本>/，并返回实际已改动列表（防止中途失败误删未改动文件） */
function installFiles(pending, applied) {
  const staging = join(UDP, 'staging', safeName(pending.version));
  const backup = join(UDP, 'prev', safeName(pending.version));
  rmSync(backup, { recursive: true, force: true });
  for (const rawRel of pending.files) {
    const rel = assertSafeRel(rawRel);
    const from = join(staging, rel);
    const to = join(ROOT, rel);
    if (!existsSync(from)) throw new Error(`暂存文件不见了：${rel}`);
    const existed = existsSync(to);
    if (existed) {
      const keep = join(backup, rel);
      mkdirSync(dirname(keep), { recursive: true });
      cpSync(to, keep, { recursive: false });
    }
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { recursive: false });
    applied.push(rel);
  }
  return { applied, backup };
}

/** 回滚：只对「真正被改动过」的文件做还原；未动过的 live 文件绝不触碰 */
function restoreFiles(version, files) {
  const backup = join(UDP, 'prev', safeName(version));
  let restored = 0;
  for (const rawRel of files) {
    const rel = assertSafeRel(rawRel);
    const kept = join(backup, rel);
    const live = join(ROOT, rel);
    if (existsSync(kept)) {
      mkdirSync(dirname(live), { recursive: true });
      cpSync(kept, live, { recursive: false });
      restored++;
    } else if (existsSync(live)) {
      // 只有确实在 applied 列表里（说明本次新建）的文件才删除
      rmSync(live, { force: true });
    }
  }
  return restored;
}

const safeName = (v) => String(v || '').replace(/[^\w.+-]/g, '_');

/* ------------------------------- 子进程 ------------------------------- */

let child = null;
let stopping = false;
let crashCount = 0;
let childStartedAt = 0;
/** 正在落地更新：这段时间子进程的生死由 applyPending 自己管，崩溃回调不许插手 */
let applyingUpdate = false;

function buildWebIfNeeded() {
  if (existsSync(join(WEB_DIST, 'index.html'))) return true;
  const vite = join(ROOT, 'web', 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(vite)) {
    log('⚠ 没有前端构建产物 web/dist，也没有 web/node_modules —— 这个包不完整');
    return false;
  }
  log('没有前端构建产物，先 build 一次…');
  const r = spawnSync(NODE, [vite, 'build'], { cwd: join(ROOT, 'web'), stdio: 'inherit' });
  return r.status === 0;
}

function startChild() {
  if (child) return child;
  childStartedAt = Date.now();
  child = spawn(NODE, [join('src', 'server.ts')], {
    cwd: DATA,
    stdio: 'inherit',
    env: {
      ...process.env,
      ECHOSODA_PORT: PORT,
      ECHOSODA_WEB_DIR: WEB_DIST,
      /** 告诉数据服务「我在监督进程里跑，更新能自动落地」 */
      ECHOSODA_SUPERVISED: '1',
    },
  });
  const me = child;
  me.on('exit', (code, signal) => {
    // 只处理「当前这个子进程」的退出：被 stopChild 主动停掉的那条不算崩溃
    if (child === me) child = null;
    if (me.__intentional || stopping || applyingUpdate) return;
    const lived = Date.now() - childStartedAt;
    log(`数据服务退出（code=${code} signal=${signal}，存活 ${Math.round(lived / 1000)}s）`);
    if (lived > 60_000) crashCount = 0; // 稳定跑过一分钟就算恢复，重置计数
    if (argv.includes('--no-restart-on-crash')) return;
    crashCount++;
    if (crashCount > 5) {
      log('连崩 5 次，放弃自动重启。看上面的报错，修好再起。');
      process.exit(1);
    }
    setTimeout(() => {
      log('重新拉起数据服务…');
      startChild();
    }, 1200);
  });
  return child;
}

async function stopChild() {
  const c = child;
  if (!c) return;
  c.__intentional = true; // 让 exit 回调别把它当崩溃
  child = null;
  const done = new Promise((r) => c.once('exit', r));
  try {
    c.kill('SIGTERM');
  } catch {
    /* 已经没了 */
  }
  const timeout = sleep(6000).then(() => 'timeout');
  if ((await Promise.race([done, timeout])) === 'timeout') {
    try {
      c.kill('SIGKILL');
    } catch {
      /* 同上 */
    }
    await done;
  }
}

/** 检测到 pending.json：停服务 → 搬文件 → 起服务 → 体检 → 不行就回滚 */
async function applyPending() {
  const pending = readJson(PENDING);
  if (!pending || !Array.isArray(pending.files)) {
    rmSync(PENDING, { force: true });
    return;
  }
  log(`发现待落地更新 ${pending.from} → ${pending.version}（${pending.files.length} 个文件）`);
  // 先把账本挪走，避免重复处理
  const claim = `${PENDING}.applying`;
  try {
    renameSync(PENDING, claim);
  } catch {
    return;
  }

  applyingUpdate = true;
  try {
    await doApply(pending, claim);
  } finally {
    applyingUpdate = false;
  }
}

async function doApply(pending, claim) {
  await stopChild();
  let ok = false;
  let error = '';
  const applied = [];
  try {
    installFiles(pending, applied);
    ok = true;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    log('搬文件失败，回滚已改动文件：', error);
  }

  const kid = ok ? startChild() : null;
  // 新版本可能要先跑一遍老库回填才 listen（实库 856 首约 30s），给 60s；代码本身崩掉是秒级返回，不会等这么久
  const health = ok && kid ? await healthy(60_000, kid) : null;
  const now = new Date().toISOString();

  if (health) {
    log(`✓ 已切到 ${health.version || pending.version}（/api/health 通过）`);
    writeJson(STATE, {
      state: 'ok',
      version: String(health.version || pending.version),
      from: pending.from,
      at: now,
      restartedAt: now,
    });
    rmSync(claim, { force: true });
    rmSync(join(UDP, 'staging', safeName(pending.version)), { recursive: true, force: true });
    pruneBackups();
    return;
  }

  // ---- 新版本起不来：仅回滚本次实际改动过的 applied 列表，绝不误删未动文件 ----
  error = error || '新版本启动后 /api/health 60s 内没通（大概率是代码本身崩了，或启动时回填卡住）';
  log('✗ 新版本没起来，回滚已改动文件：', error);
  await stopChild();
  const restored = restoreFiles(pending.version, applied);
  log(`已还原 ${restored} 个文件，重新起回旧版本`);
  startChild();
  const back = await healthy(60_000, child);
  writeJson(STATE, {
    state: 'failed',
    version: pending.version,
    from: pending.from,
    at: now,
    error: `${error}；已回滚 ${restored} 个文件${back ? `，旧版 ${back.version} 正常运行` : '，但旧版也没起来，需要人工处理'}`,
  });
  rmSync(claim, { force: true });
}

function compareSemver(a, b) {
  const pa = String(a).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** 只留最近 3 代备份（按语义版本排序，避免 0.10.0 被排在 0.2.0 前面误删） */
function pruneBackups() {
  try {
    const dir = join(UDP, 'prev');
    if (!existsSync(dir)) return;
    const list = readdirSafe(dir).sort(compareSemver);
    for (const name of list.slice(0, Math.max(0, list.length - 3))) {
      rmSync(join(dir, name), { recursive: true, force: true });
    }
  } catch {
    /* 清理失败无所谓 */
  }
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/* --------------------------------- 主流程 --------------------------------- */

async function manualRollback() {
  const state = readJson(STATE);
  const pending = readJson(PENDING);
  const version = state?.version || pending?.version;
  if (!version) {
    log('没有可回滚的记录（.update/state.json 里没有 version）');
    return;
  }
  const backup = join(UDP, 'prev', safeName(version));
  if (!existsSync(backup)) {
    log(`找不到 ${version} 的备份目录：${backup}`);
    return;
  }
  const files = [];
  const walk = (dir, prefix) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(join(dir, ent.name), rel);
      else files.push(rel);
    }
  };
  walk(backup, '');
  log(`回滚 ${version}：还原 ${files.length} 个文件`);
  await stopChild();
  const restored = restoreFiles(version, files);
  writeJson(STATE, { state: 'ok', version: 'rollback', from: version, at: new Date().toISOString(), error: '' });
  log(`已还原 ${restored} 个文件，重启…`);
  startChild();
}

async function main() {
  if (argv.includes('--rollback')) {
    await manualRollback();
    const h = await healthy(30_000);
    log(h ? `✓ 回滚后运行正常（${h.version}）` : '✗ 回滚后仍然起不来，看日志');
    await new Promise((r) => child?.once('exit', r));
    return;
  }

  log(`EchoSoda 启动器 · 应用根目录 ${ROOT}`);
  buildWebIfNeeded();
  startChild();
  // 老库首次启动要跑伴奏 / 语种 / 上游身份回填，856 首的实库实测约 30s，所以初次等待放宽到 90s
  const h = await healthy(90_000);
  if (h) log(`✓ 数据服务就绪 http://${HOST}:${PORT}/ · 版本 ${h.version || '?'}`);
  else log('⚠ 90s 内 /api/health 没通，页面会显示连不上；看上面的报错');

  // 落地循环：盯着 pending.json
  let applying = false;
  const timer = setInterval(async () => {
    if (applying || !existsSync(PENDING)) return;
    applying = true;
    try {
      await applyPending();
    } catch (err) {
      log('落地过程抛错：', err instanceof Error ? err.message : err);
    } finally {
      applying = false;
    }
  }, 400);

  const shutdown = async (sig) => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    log(`收到 ${sig}，停止数据服务…`);
    await stopChild();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

void main();
