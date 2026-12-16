/**
 * 数据服务入口：HTTP API（默认 7311）。
 *
 * 设计原则：
 *   - 单一事实源在 SQLite（data/library.db），API 只是读模型的出口
 *   - /api/bootstrap 一次给前端整包，前端不做文件依赖、不做拼接式读取
 *   - 封面走 /api/img 反代 + 本地磁盘缓存，避免浏览器直连 B 站/网易图床失败
 *
 * 结构（2026-12-11 拆分，行为不变）：
 *   srv-helpers.ts        公共小件（num / playEpochOf / 域名白名单 / MIME 表）
 *   srv-audio-resolve.ts  播放判定顺位（本地 → 缓存池 → 锁定 → 方案 B）
 *   srv-audio-stream.ts   音频流链路（本地直读 / 上游代理 / 旁路写缓存）
 *   srv-imgcache.ts       封面反代 + 磁盘缓存瘦身
 *   routes-library.ts     曲库域路由（tracks / playlists / likes / history / search / 语种）
 *   routes-audio.ts       音源域路由（stream / lock / local-audio / playback）
 *   routes-platform.ts    平台与导入域路由（账号 / 封面 / 歌词 / 导入 / 缓存池 / 代理 / SSE）
 */
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, normalize, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { PKG_ROOT, dbPath, openDb } from './db.ts';
import { corsHeadersFor, createRouter, HttpError } from './http.ts';
import { FavError, fetchFavorites } from './favimport.ts';
import { envProxyUrl } from './net.ts';
import { backfillInstrumental } from './instrumental.ts';
import { backfillLanguage } from './langdet.ts';
import { backfillTags } from './tagdim.ts';
import { backfillArtistSrc } from './clean.ts';
import { backfillOrigins } from './playlistops.ts';
import { setCookieProvider } from './bili.ts';
import { backfillCovers } from './platform-info.ts';
import { dropHistoryPlaylist, bootstrap } from './repo.ts';
import { roots, setRoots, startBuildIndex } from './localindex.ts';
import { installExitCleanup, bootstrapProxy } from './mihomo.ts';
import { closeAllEventsClients, publishEvent } from './events.ts';
import { setImageCacheDir } from './srv-imgcache.ts';
import { proxyAudio, proxyStream, streamLocalFile } from './srv-audio-stream.ts';
import type { SrvDeps } from './srv-deps.ts';
import { libraryRoutes } from './routes-library.ts';
import { audioRoutes } from './routes-audio.ts';
import { recognizeRoutes } from './routes-recognize.ts';
import { platformRoutes } from './routes-platform.ts';
import { aidjRoutes } from './routes-aidj.ts';
import { modeRoutes } from './routes-modes.ts';
import { appVersion, startAutoUpdateCheck, updateRoutes } from './updater.ts';

const PORT = Number(process.env.ECHOSODA_PORT || 7311);
const HOST = process.env.ECHOSODA_HOST || '127.0.0.1';
const CACHE_DIR = resolve(PKG_ROOT, '.cache', 'img');
/**
 * 静态站点目录：ECHOSODA_WEB_DIR 没给就自动认仓库里的 `web/dist`（存在才认）。
 *
 * 2026-12-15 事故：有人手动起 `node src/server.ts` 时没带这个 env，7311 的 `/` 回
 * `{"error":"no route for GET /"}` —— 页面整张打不开，浏览器里只会看到 404。
 * 单端口模式下本来就该由它托管前端，默认值补上，env 仍然优先（打包/发布可覆盖）。
 */
const WEB_DIR = process.env.ECHOSODA_WEB_DIR
  ? resolve(process.env.ECHOSODA_WEB_DIR)
  : existsSync(resolve(PKG_ROOT, '..', 'web', 'dist'))
    ? resolve(PKG_ROOT, '..', 'web', 'dist')
    : '';

const db = openDb();
/** 供自检（selftest）直接驱动缓存池等需要库句柄的纯函数 */
export const serverDb = db;
// 规格书 v2 第一节：老库补齐「纯伴奏」标记（靠 meta 版本标记只跑一次）
try {
  const filled = backfillInstrumental(db);
  if (filled) console.log(`[data-service] 伴奏标记回填 ${filled} 首`);
} catch (err) {
  console.warn('[data-service] 伴奏标记回填跳过：', err instanceof Error ? err.message : String(err));
}
// 曲目语种回填（langdet.ts）：歌单列表 / 语种校对 / 智能拆解读的都是这一列。
// 必须在伴奏回填之后跑——判定要先看 is_instrumental。手改过的行（language_src='user'）不动。
try {
  const filled = backfillLanguage(db);
  if (filled) console.log(`[data-service] 语种回填 ${filled} 首`);
} catch (err) {
  console.warn('[data-service] 语种回填跳过：', err instanceof Error ? err.message : String(err));
}
// 五维标签回填（tagdim.ts：语种 / 风格 / 场景 / 情感 / 主题）：统计页与用户画像读的是 track_tags。
// 必须在语种回填之后跑——语种维直接吃 tracks.language，顺手把空语种的行一起补上。手工标签（src='user'）不动。
try {
  const r = backfillTags(db);
  if (r) console.log(`[data-service] 五维标签回填 ${r.tracks} 首 / ${r.rows} 行（补语种 ${r.languageFilled}）${r.tookMs}ms`);
} catch (err) {
  console.warn('[data-service] 五维标签回填跳过：', err instanceof Error ? err.message : String(err));
}
// 导入歌单的上游身份回填（playlist_origin）：老库里那几张导入歌单也认得出「是哪个上游歌单」，
// 这样它们下一次重新导入会并进原歌单，而不是新建一张重名、内容还部分重复的。
try {
  const r = backfillOrigins(db);
  if (r.filled) console.log(`[data-service] 上游身份回填 ${r.filled} 张歌单（${r.skipped} 张认不出，跳过）`);
} catch (err) {
  console.warn('[data-service] 上游身份回填跳过：', err instanceof Error ? err.message : String(err));
}
// 老库补「艺人来历」（artist_src）：迁库进来的行没有来源信息，校对靠它判断能不能把艺人塞进搜索词。
// 只在 meta 无标记时跑一次；导入/校对写过的行不动。
try {
  const n = backfillArtistSrc(db);
  if (n) console.log(`[data-service] 艺人来历回填 ${n} 首`);
} catch (err) {
  console.warn('[data-service] 艺人来历回填跳过：', err instanceof Error ? err.message : String(err));
}
// 「最近播放」歌单已废弃：老库里残留的那一行在这里清掉（历史播放页直接读 play_history）
dropHistoryPlaylist(db);
// 登录态 Cookie 存在本服务的库里（meta 表），bili.ts 每次请求自己去取
setCookieProvider(
  () =>
    (db.prepare(`SELECT value FROM meta WHERE key = 'bili_cookie'`).get() as { value?: string } | undefined)?.value || ''
);

/* 后台封面回填：把「无封面 / B 站图床」的曲目换成主流平台封面，不阻塞启动。
   首次跑完后再重启就是 0 条（已替换），不会重复打外网。
   延迟 8s 再开跑：这段会连着打几十次网易云/QQ，立刻跑会把启动期的端口响应拖到 10s 级
   （表现为「服务刚起来时接口要等很久」）。 */
setTimeout(() => {
  void (async () => {
    try {
      const r = await backfillCovers(db, { throttleMs: 350 });
      if (r.total) console.log('[data-service] 封面回填完成', JSON.stringify(r));
    } catch (err) {
      console.error('[data-service] 封面回填失败', err);
    }
  })();
}, 8000);

/* 本地音乐目录索引：目录不写死——env ECHOSODA_MUSIC_DIRS（分号分隔）作启动默认，
  之后可在设置页 / API 改（meta 表 music_roots）。有目录就后台建索引。 */
(() => {
  const envDirs = (process.env.ECHOSODA_MUSIC_DIRS || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  if (envDirs.length && !roots(db).length) setRoots(db, envDirs);
  if (roots(db).length) {
    const st = startBuildIndex(db);
    console.log(`[data-service] 本地索引开始（roots=${roots(db).length}）`, st.startedAt);
  }
})();

/** 登录态失效时把这件事推给前端（原 server.ts auth/status 里的告警逻辑抽出复用） */
export function notifyBiliExpired(reason: string): void {
  publishEvent({
    id: 'auth-bilibili-expired',
    type: 'auth.expired',
    title: 'B站登录已失效',
    subtitle: '点击重新扫码',
    tone: 'warning',
    ttl: 0,
    payload: { platform: 'bilibili', reason },
  });
}

setImageCacheDir(CACHE_DIR);

const boundProxyAudio = (ctx: Parameters<typeof proxyAudio>[0], ti: number, refresh = false) => proxyAudio(ctx, ti, refresh, db);
const boundProxyStream = (
  ctx: Parameters<typeof proxyStream>[0],
  url: string,
  quality: string,
  source?: string,
  captureTi?: number,
  playSignal?: AbortSignal
) => proxyStream(ctx, url, quality, source, captureTi, playSignal, db);

const deps: SrvDeps = {
  db,
  PORT,
  CACHE_DIR,
  WEB_DIR,
  proxyAudio: boundProxyAudio,
  proxyStream: boundProxyStream,
  streamLocalFile,
  readFavorites: async (mediaId: string, pages: number) => {
    const cookie = (db.prepare(`SELECT value FROM meta WHERE key = 'bili_cookie'`).get() as { value?: string } | undefined)?.value || '';
    try {
      return await fetchFavorites(mediaId, pages, cookie);
    } catch (err) {
      if (err instanceof FavError) {
        if (err.needLogin) {
          publishEvent({
            id: 'auth-required',
            type: 'auth.required',
            title: '需要登录 B 站才能读取这个收藏夹',
            subtitle: err.message,
            tone: 'warning',
            ttl: 0,
            payload: {
              platform: 'bilibili',
              reason: err.message,
              code: err.code,
              loggedIn: Boolean(cookie),
              mediaId,
            },
          });
        }
        throw new HttpError(err.needLogin ? 403 : 400, err.message, {
          needLogin: err.needLogin,
          platform: 'bilibili',
          code: err.code,
        });
      }
      throw new HttpError(502, err instanceof Error ? err.message : String(err), { needLogin: false, platform: 'bilibili' });
    }
  },
  envSystemProxyHint: () => envProxyUrl(),
};

/* -------------------------------- 路由 -------------------------------- */

const routes: import('./http.ts').Route[] = [
  { method: 'GET', path: '/api/health', handler: () => ({ ok: true, service: 'echosoda-data-service', version: appVersion(), db: dbPath(), port: PORT }) },
  { method: 'GET', path: '/api/meta', handler: () => ({ db: dbPath(), cacheDir: CACHE_DIR, webDir: WEB_DIR || null, version: appVersion() }) },
  ...libraryRoutes(deps),
  ...audioRoutes(deps),
  ...recognizeRoutes(deps),
  ...platformRoutes(deps),
  ...aidjRoutes(deps),
  ...modeRoutes(deps),
  ...updateRoutes(),
];

/* --------------------------- 静态站点（可选） --------------------------- */

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const COMPRESSIBLE_EXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const a = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  const b = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const rel = relative(a, b);
  return rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel);
}

async function serveStatic(ctx: import('./http.ts').Ctx): Promise<boolean> {
  if (!WEB_DIR || !existsSync(WEB_DIR)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(ctx.url.pathname);
  } catch {
    throw new HttpError(400, 'invalid static path encoding');
  }
  const rel = normalize(decoded).replace(/^([/\\])+/, '');
  const file = resolve(WEB_DIR, rel || 'index.html');
  if (!isInsideDir(WEB_DIR, file)) return false;
  let target = file;
  let st = await stat(file).catch(() => null);
  if (!st || !st.isFile()) {
    // 明确带静态资源后缀的文件不存在时返回 404，别吐 index.html 伪装成字体/JS
    if (/\.(js|mjs|css|woff2?|png|jpe?g|webp|svg|ico|json|map)$/i.test(rel)) return false;
    target = resolve(WEB_DIR, 'index.html');
    st = await stat(target).catch(() => null);
    if (!st || !st.isFile()) return false;
  }
  const ext = extname(target).toLowerCase();
  const relToWeb = relative(WEB_DIR, target).replace(/\\/g, '/');
  const isHashedAsset = relToWeb.startsWith('assets/') || relToWeb.startsWith('fonts/');
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const cors = corsHeadersFor(ctx.req);
  const cacheControl = isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache';
  const inm = typeof ctx.req.headers['if-none-match'] === 'string' ? ctx.req.headers['if-none-match'].trim() : '';
  if (inm && inm === etag) {
    ctx.res.writeHead(304, { ...cors, etag, 'cache-control': cacheControl });
    ctx.res.end();
    return true;
  }
  const raw = await readFile(target);
  const useGzip = COMPRESSIBLE_EXT.has(ext) && raw.length >= 1024 && /\bgzip\b/i.test(String(ctx.req.headers['accept-encoding'] || ''));
  const body = useGzip ? gzipSync(raw, { level: 6 }) : raw;
  const headers: Record<string, string> = {
    ...cors,
    'content-type': STATIC_MIME[ext] || 'application/octet-stream',
    'cache-control': cacheControl,
    etag,
    'content-length': String(body.length),
  };
  if (useGzip) {
    headers['content-encoding'] = 'gzip';
    headers.vary = 'Accept-Encoding';
  }
  ctx.res.writeHead(200, headers);
  if (ctx.req.method === 'HEAD') ctx.res.end();
  else ctx.res.end(body);
  return true;
}

/* -------------------------------- 启动 -------------------------------- */

export const server = createRouter({
  routes,
  fallback: async (ctx) => {
    if (ctx.url.pathname.startsWith('/api/')) return false;
    if (ctx.req.method !== 'GET' && ctx.req.method !== 'HEAD') return false;
    return await serveStatic(ctx);
  },
});

server.listen(PORT, HOST, () => {
  const b = bootstrap(db);
  const addr = server.address();
  const shown = typeof addr === 'object' && addr ? addr.port : PORT;
  console.log(`[data-service] http://${HOST}:${shown}`);
  console.log(`[data-service] db=${dbPath()}`);
  console.log(
    `[data-service] 曲目 ${b.stats.tracks} / 歌单 ${b.stats.playlists} / 艺人 ${b.stats.artists} / 专辑 ${b.stats.albums} / 历史 ${b.stats.history} / 喜欢 ${b.liked.length}`
  );
  if (!b.stats.tracks) console.log('[data-service] 库是空的，先跑一次：node src/importer.ts --seed');
  // 代理内核随服务启动拉起；退出时连带清理子进程（不留孤儿）
  installExitCleanup();
  if (process.env.ECHOSODA_SKIP_PROBE !== '1') {
    void bootstrapProxy(db).then(() => console.log('[data-service] 代理内核初始化完成'));
  }
  // 自更新定时检查（默认关；ECHOSODA_UPDATE_AUTOCHECK=1 才跑）
  startAutoUpdateCheck();
});

let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    closeAllEventsClients();
    const forceExit = setTimeout(() => {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    }, 3000);
    if (typeof forceExit.unref === 'function') forceExit.unref();
    server.close(() => {
      clearTimeout(forceExit);
      try {
        db.close();
      } catch {
        /* ignore */
      }
      process.exit(0);
    });
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  });
}

// 供 /api/auth/status 等域路由复用的账号失效告警（原逻辑留在 routes-platform 内联，导出仅为兼容）
void notifyBiliExpired;