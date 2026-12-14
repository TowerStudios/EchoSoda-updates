/**
 * 自更新（检查 / 下载 / 暂存），落地由 `tools/start.mjs` 监督进程负责。
 *
 * 分两半，责任刻意分开：
 *   · 本文件（跑在数据服务里）：读通道清单 → 只下 sha256 变了的文件 → 校验 → 落到 `.update/staging/<版本>/`
 *     → 写 `.update/pending.json` 就收手。**不碰正在运行的代码**，所以不会把服务搞成半新半旧。
 *   · `tools/start.mjs`（进程外面）：看到 pending.json 就停掉子进程 → 备份旧文件 → 搬新文件 → 起服务
 *     → 探 /api/health；起了就记 ok，起不来就整批回滚再起旧版。备份在 `.update/prev/<版本>/`。
 *
 * 通道协议（一个纯静态目录就够了，GitHub Release / OSS / nginx 都行）：
 *   GET <base>/latest.json
 *   {
 *     "version": "0.2.0",
 *     "notes": ["…"],                        // 可选，更新说明
 *     "publishedAt": "2026-12-13T00:00:00Z", // 可选
 *     "files": [
 *       { "path": "web/dist/index.html", "size": 410, "sha256": "…", "url": "./files/web/dist/index.html" }
 *     ]
 *   }
 *   url 可省；省略时按 `<base>/files/<path>` 取。path 一律相对**应用根目录**（package.json 那一层）。
 *
 * 热更新边界（哪些东西会被换掉）：
 *   · web/dist          前端整包，换完浏览器重连即生效（页面自己 reload）
 *   · data-service/src  后端源码，跟着监督进程重启生效（约 1–2 秒，前端有断线重连，不用手动刷新）
 *   · 其余运行期数据永远不会被更新覆盖：data-service/data、.cache、tools/mihomo、runtime、.update
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PKG_ROOT } from './db.ts';
import { assertSafeExternalUrl, directFetch, getProxyEndpoint, proxyBuffer } from './net.ts';
import { publishEvent } from './events.ts';
import { HttpError, type Route } from './http.ts';

/** 应用根目录（= 仓库根，package.json 所在那一层） */
export const APP_ROOT = resolve(PKG_ROOT, '..');
const UPDATE_DIR = join(APP_ROOT, '.update');
const STAGING_DIR = join(UPDATE_DIR, 'staging');
const PENDING = join(UPDATE_DIR, 'pending.json');
const STATE = join(UPDATE_DIR, 'state.json');
const LAST_CHECK = join(UPDATE_DIR, 'last-check.json');
const CONFIG = join(APP_ROOT, 'update.config.json');

/** 这些前缀下的文件，更新包一律不许覆盖（用户数据、凭据、缓存、第三方二进制、监督进程自己的账本） */
const PROTECTED = [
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

export interface UpdateFile {
  path: string;
  size?: number;
  sha256?: string;
  url?: string;
}

export interface UpdateManifest {
  version: string;
  notes?: string[];
  publishedAt?: string;
  files: UpdateFile[];
}

export interface UpdateCheckResult {
  ok: true;
  current: string;
  latest: string;
  available: boolean;
  downgrade: boolean;
  notes: string[];
  publishedAt: string | null;
  /** 需要下载的文件数（按 sha256 比对，本地已一样的跳过） */
  changed: number;
  /** 需要下载的字节数 */
  downloadBytes: number;
  channel: string;
  checkedAt: string;
}

/* ------------------------------- 基础工具 ------------------------------- */

/** 允许热更新覆盖的白名单（与 release.mjs UPDATABLE 一致），配合 PROTECTED 双重防护 */
const ALLOWED_PREFIXES = ['web/dist/', 'data-service/src/', 'data-service/seed/', 'docs/'];
/** 一律按小写比对：Windows 路径大小写不敏感，清单里写 README.md 也得认 */
const ALLOWED_EXACT = new Set(
  ['package.json', 'data-service/package.json', 'tools/start.mjs', 'tools/serve.mjs', 'tools/release.mjs', 'README.md'].map((p) =>
    p.toLowerCase()
  )
);

let cachedAppVersion: string | null = null;

/** 应用版本：根 package.json 的 version（进程内缓存，避免每次 /api/health 同步读盘） */
export function appVersion(): string {
  if (cachedAppVersion) return cachedAppVersion;
  try {
    const pkg = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')) as { version?: string };
    cachedAppVersion = pkg.version || '0.0.0';
    return cachedAppVersion;
  } catch {
    return '0.0.0';
  }
}

/** 更新通道地址：env 优先，其次 update.config.json（放在应用根目录，改一行就换通道） */
export function updateChannel(): { base: string; autoCheck: boolean; autoApply: boolean } {
  let file: { url?: string; autoCheck?: boolean; autoApply?: boolean } = {};
  try {
    if (existsSync(CONFIG)) file = JSON.parse(readFileSync(CONFIG, 'utf8'));
  } catch {
    /* 配置坏了就当没配 */
  }
  const base = (process.env.ECHOSODA_UPDATE_URL || file.url || '').trim().replace(/\/+$/, '');
  const flag = (v: string | undefined, fb: boolean): boolean => (v === undefined || v === '' ? fb : v === '1' || v === 'true');
  return {
    base,
    autoCheck: flag(process.env.ECHOSODA_UPDATE_AUTOCHECK, file.autoCheck ?? false),
    autoApply: flag(process.env.ECHOSODA_UPDATE_AUTOAPPLY, file.autoApply ?? false),
  };
}

/** 是否由 tools/start.mjs 拉起（只有被监督时才能自动落地并重启） */
export function supervised(): boolean {
  return process.env.ECHOSODA_SUPERVISED === '1';
}

export function writeChannelConfig(url: string): void {
  let prev: Record<string, unknown> = {};
  try {
    if (existsSync(CONFIG)) prev = JSON.parse(readFileSync(CONFIG, 'utf8')) as Record<string, unknown>;
  } catch {
    prev = {};
  }
  const next = { ...prev, url: url.trim() };
  const tmp = `${CONFIG}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  renameSync(tmp, CONFIG);
}

function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256OfFile(file: string): string | null {
  try {
    return sha256Of(readFileSync(file));
  } catch {
    return null;
  }
}

/** 路径必须落在应用根白名单内，且大小写不敏感命中 PROTECTED 一律拒收（防 Windows 大小写绕过） */
export function assertSafePath(rel: string): string {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('\0')) throw new HttpError(400, `更新清单里有非法路径：${rel}`);
  if (/^[a-zA-Z]:/.test(clean) || clean.split('/').includes('..') || clean.split('/').includes('.')) {
    throw new HttpError(400, `更新清单里有越界路径：${rel}`);
  }
  const lower = clean.toLowerCase();
  for (const p of PROTECTED) {
    const pl = p.toLowerCase();
    if (lower === pl || lower.startsWith(`${pl}/`)) throw new HttpError(400, `更新包试图覆盖受保护路径：${clean}`);
  }
  const allowed =
    ALLOWED_EXACT.has(lower) || ALLOWED_PREFIXES.some((prefix) => lower.startsWith(prefix));
  if (!allowed) throw new HttpError(400, `更新包路径不在允许更新的白名单内：${clean}`);
  return clean;
}

/** 版本比较（只认数字段：0.10.0 > 0.9.0；不带预发布标记，够用且不会判错） */
export function compareVersion(a: string, b: string): number {
  const pa = String(a).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** 取一个 URL 的字节（先走代理内核，失败再直连；GitHub 在国内基本得靠前者） */
async function getBuffer(url: string, timeoutMs = 20_000): Promise<Buffer> {
  const ep = getProxyEndpoint();
  if (ep) {
    try {
      const r = await proxyBuffer(url, { timeoutMs });
      if (r.status >= 200 && r.status < 300) return Buffer.from(r.buf);
    } catch {
      /* 代理挂了就直连试一次 */
    }
  }
  const res = await directFetch(url, { timeoutMs, headers: { 'cache-control': 'no-cache' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function getManifest(base: string): Promise<UpdateManifest> {
  if (!base) throw new HttpError(400, '还没配置更新通道（ECHOSODA_UPDATE_URL 或 update.config.json 的 url）');
  const url = base.endsWith('.json') ? base : `${base}/latest.json`;
  const raw = await getBuffer(url, 12_000);
  let m: UpdateManifest;
  try {
    m = JSON.parse(raw.toString('utf8')) as UpdateManifest;
  } catch {
    throw new HttpError(502, `通道清单不是合法 JSON：${url}`);
  }
  if (!m || typeof m.version !== 'string' || !Array.isArray(m.files)) {
    throw new HttpError(502, `通道清单缺 version / files：${url}`);
  }
  for (const f of m.files) {
    assertSafePath(f.path);
    if (!f.sha256 || !/^[a-f0-9]{64}$/i.test(f.sha256)) {
      throw new HttpError(502, `更新清单缺少合法 sha256 校验值：${f.path}`);
    }
  }
  return m;
}

function fileUrl(base: string, f: UpdateFile): string {
  const baseRoot = base.replace(/\/latest\.json$/, '');
  const baseOrigin = new URL(baseRoot).origin;
  const resolved = f.url
    ? /^https?:\/\//i.test(f.url)
      ? f.url
      : `${baseRoot}/${f.url.replace(/^\.?\//, '')}`
    : `${baseRoot}/files/${f.path.split('/').map(encodeURIComponent).join('/')}`;
  const target = new URL(resolved);
  // 禁止清单指向跨源地址（防止借热更新把内部端口/第三方恶意文件拉入 staging）
  if (target.origin !== baseOrigin) {
    throw new HttpError(400, `更新文件地址不允许跨源：${target.origin}（通道为 ${baseOrigin}）`);
  }
  return target.toString();
}

/* -------------------------------- 内存态 -------------------------------- */

export const updateState = {
  phase: 'idle' as 'idle' | 'checking' | 'downloading' | 'staged' | 'applying',
  /** 下载进度（前端进度条用） */
  progress: { done: 0, total: 0, bytes: 0, bytesTotal: 0 },
  lastCheck: null as null | UpdateCheckResult,
  lastError: '',
  /** 已暂存待监督进程落地的版本 */
  stagedVersion: '',
};

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** 落地的结果（由监督进程写）：最后一版的成败与时间 */
export interface ApplyRecord {
  state: 'ok' | 'failed';
  version: string;
  from: string;
  at: string;
  error?: string;
  restartedAt?: string;
}

export function lastApply(): ApplyRecord | null {
  return readJson<ApplyRecord>(STATE);
}

export function pendingUpdate(): { version: string; files: string[]; at: string } | null {
  return readJson(PENDING);
}

/* ------------------------------ 检查 / 下载 ------------------------------ */

export async function checkForUpdate(): Promise<UpdateCheckResult> {
  const { base } = updateChannel();
  const current = appVersion();
  const busy = updateState.phase === 'downloading' || updateState.phase === 'applying' || updateState.phase === 'staged';
  if (!busy) updateState.phase = 'checking';
  try {
    const m = await getManifest(base);
    const cmp = compareVersion(m.version, current);
    const changed = m.files.filter((f) => sha256OfFile(join(APP_ROOT, assertSafePath(f.path))) !== f.sha256);
    const downloadBytes = changed.reduce((n, f) => n + (f.size || 0), 0);
    const result: UpdateCheckResult = {
      ok: true,
      current,
      latest: m.version,
      available: cmp > 0 && changed.length > 0,
      downgrade: cmp < 0,
      notes: Array.isArray(m.notes) ? m.notes : m.notes ? [String(m.notes)] : [],
      publishedAt: m.publishedAt || null,
      changed: changed.length,
      downloadBytes,
      channel: base,
      checkedAt: new Date().toISOString(),
    };
    updateState.lastCheck = result;
    try {
      mkdirSync(UPDATE_DIR, { recursive: true });
      writeFileSync(LAST_CHECK, JSON.stringify(result, null, 2), 'utf8');
    } catch {
      /* 落盘失败不影响结果 */
    }
    if (!busy && updateState.phase === 'checking') updateState.phase = 'idle';
    return result;
  } catch (err) {
    if (!busy && updateState.phase === 'checking') updateState.phase = 'idle';
    const msg = err instanceof Error ? err.message : String(err);
    updateState.lastError = msg;
    throw err;
  }
}

/** 下载新版本到 .update/staging/<版本>/（逐文件校验 sha256），原子写 pending.json 交给监督进程 */
export async function applyUpdate(): Promise<{
  ok: true;
  version: string;
  files: string[];
  staged: string;
  needsRestart: boolean;
  supervised: boolean;
}> {
  if (updateState.phase === 'downloading' || updateState.phase === 'applying') {
    throw new HttpError(409, `正在${updateState.phase === 'downloading' ? '下载' : '应用'}更新，别急`);
  }
  // 立即同步占位，防止并发请求在 await getManifest() 窗口里同时通过检查
  updateState.phase = 'downloading';
  const { base } = updateChannel();
  const current = appVersion();
  let m: UpdateManifest;
  let targets: UpdateFile[];
  try {
    m = await getManifest(base);
    if (compareVersion(m.version, current) <= 0) {
      throw new HttpError(400, `通道上的 ${m.version} 不比当前的 ${current} 新，没什么可更的`);
    }
    targets = m.files.filter((f) => sha256OfFile(join(APP_ROOT, assertSafePath(f.path))) !== f.sha256);
    if (!targets.length) {
      throw new HttpError(400, `清单说 ${m.version} 但没有任何文件需要下载（通道没重新打包？）`);
    }
  } catch (err) {
    updateState.phase = 'idle';
    throw err;
  }

  const staging = join(STAGING_DIR, m.version.replace(/[^\w.+-]/g, '_'));
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });

  updateState.progress = { done: 0, total: targets.length, bytes: 0, bytesTotal: targets.reduce((n, f) => n + (f.size || 0), 0) };
  publishEvent({
    id: 'update-download',
    type: 'update.downloading',
    title: `正在下载更新 ${m.version}`,
    subtitle: `${targets.length} 个文件 · ${(updateState.progress.bytesTotal / 1048576).toFixed(1)} MiB`,
    tone: 'neutral',
    ttl: 0,
    payload: { version: m.version },
  });

  const written: string[] = [];
  try {
    for (const f of targets) {
      const rel = assertSafePath(f.path);
      const buf = await getBuffer(fileUrl(base, f));
      const got = sha256Of(buf);
      if (!f.sha256 || got.toLowerCase() !== f.sha256.toLowerCase()) {
        throw new HttpError(502, `${rel} 校验失败（期望 ${(f.sha256 || '').slice(0, 12)}… 实得 ${got.slice(0, 12)}…），通道上的包坏了`);
      }
      const dest = join(staging, rel);
      mkdirSync(resolve(dest, '..'), { recursive: true });
      writeFileSync(dest, buf);
      written.push(rel);
      updateState.progress = {
        ...updateState.progress,
        done: updateState.progress.done + 1,
        bytes: updateState.progress.bytes + buf.length,
      };
    }
  } catch (err) {
    updateState.phase = 'idle';
    updateState.lastError = err instanceof Error ? err.message : String(err);
    rmSync(staging, { recursive: true, force: true });
    publishEvent({
      id: 'update-download',
      type: 'update.failed',
      title: '更新下载失败',
      subtitle: updateState.lastError,
      tone: 'error',
      ttl: 6000,
    });
    throw err;
  }

  // 落地清单：先写临时文件再 rename，避免 tools/start.mjs 400ms 轮询读到半截 JSON 把更新静默删掉
  mkdirSync(UPDATE_DIR, { recursive: true });
  const pending = { version: m.version, from: current, files: written, at: new Date().toISOString() };
  const tmpPending = `${PENDING}.tmp`;
  writeFileSync(tmpPending, JSON.stringify(pending, null, 2), 'utf8');
  renameSync(tmpPending, PENDING);
  updateState.phase = 'staged';
  updateState.stagedVersion = m.version;
  publishEvent({
    id: 'update-download',
    type: 'update.staged',
    title: `更新 ${m.version} 已下载完成`,
    subtitle: supervised() ? '正在重启并切到新版本…' : '监督进程没在跑，重启 `node tools/start.mjs` 后才会落地',
    tone: supervised() ? 'neutral' : 'warning',
    ttl: 0,
    payload: { version: m.version, supervised: supervised() },
  });
  return { ok: true, version: m.version, files: written, staged: staging, needsRestart: true, supervised: supervised() };
}

/* --------------------------------- 路由 --------------------------------- */

export function updateRoutes(): Route[] {
  return [
    {
      method: 'GET',
      path: '/api/update/status',
      handler: () => {
        const { base, autoCheck, autoApply } = updateChannel();
        const pending = pendingUpdate();
        const current = appVersion();
        /**
         * 上次检查的「有新版本」不能一直挂在那儿：更新落地重启之后 current 已经追上了 latest，
         * 这时还显示「可升级」就是骗人（页面上会变成 v0.1.1 → v0.1.1）。
         */
        let lastCheck = updateState.lastCheck || readJson<UpdateCheckResult>(LAST_CHECK);
        if (lastCheck && compareVersion(lastCheck.latest, current) <= 0) lastCheck = { ...lastCheck, available: false };
        return {
          current,
          channel: base,
          configured: Boolean(base),
          supervised: supervised(),
          autoCheck,
          autoApply,
          phase: updateState.phase,
          progress: updateState.progress,
          pending,
          last: lastApply(),
          lastCheck,
          lastError: updateState.lastError,
          /** 一键落地的命令（监督进程没在跑时前端照样能提示用户怎么做） */
          hint: supervised()
            ? ''
            : `更新需要监督进程落地：先在应用根目录执行 node tools/start.mjs（或用 START.cmd 启动）`,
        };
      },
    },
    { method: 'POST', path: '/api/update/check', handler: () => checkForUpdate() },
    {
      method: 'POST',
      path: '/api/update/apply',
      handler: async () => {
        const r = await applyUpdate();
        // 被监督时：等监督进程看到 pending.json 停掉本进程（约 0.3–1s），先把响应送出去
        return r;
      },
    },
    {
      method: 'PUT',
      path: '/api/update/config',
      handler: async (ctx) => {
        const url = String((ctx.body?.url ?? '') as string).trim();
        if (url !== '') {
          try {
            await assertSafeExternalUrl(url, { allowLoopback: process.env.ECHOSODA_ALLOW_LOCAL_UPDATE === '1' });
          } catch (err) {
            throw new HttpError(400, err instanceof Error ? err.message : '更新通道地址不合法');
          }
        }
        writeChannelConfig(url);
        return { ok: true, channel: url };
      },
    },
    {
      method: 'GET',
      path: '/api/update/manifest',
      handler: async () => {
        const { base } = updateChannel();
        return getManifest(base);
      },
    },
  ];
}

/* ------------------------------ 后台自动检查 ------------------------------ */

const SIX_HOURS = 6 * 3600_000;

/**
 * 定时检查（默认关，开法：ECHOSODA_UPDATE_AUTOCHECK=1 或 update.config.json 的 autoCheck）。
 * 只检查 + 推一条「发现新版本」的事件，不擅自重启用户正在听歌的进程；
 * 想要全自动就把 ECHOSODA_UPDATE_AUTOAPPLY=1 一起开。
 */
export function startAutoUpdateCheck(): void {
  const { autoCheck, autoApply, base } = updateChannel();
  if (!autoCheck || !base) return;
  const tick = async (): Promise<void> => {
    try {
      const r = await checkForUpdate();
      if (!r.available) return;
      if (autoApply && supervised()) {
        await applyUpdate();
        return;
      }
      publishEvent({
        id: 'update-available',
        type: 'update.available',
        title: `发现新版本 ${r.latest}`,
        subtitle: '点顶栏「升级版本」或设置页「应用更新」立即升级',
        tone: 'neutral',
        ttl: 0,
        payload: { version: r.latest, current: r.current, notes: r.notes },
      });
    } catch (err) {
      updateState.lastError = err instanceof Error ? err.message : String(err);
    }
  };
  setTimeout(() => void tick(), 60_000);
  const t = setInterval(() => void tick(), SIX_HOURS);
  // 定时器不该把进程钉住（服务本来常驻，这里只是姿态）
  if (typeof t.unref === 'function') t.unref();
}
