/**
 * 平台与导入域路由：封面/歌词反代、B 站账号中心、网易云账号、搜索（在线）、
 * B 站收藏夹导入、分享导入、本地文件夹导入、本地索引、封面 4 级链、歌词偏移、缓存池、代理内核、SSE。
 */
import { rmSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { HttpError, corsHeadersFor, rawResponse, type Route } from './http.ts';
import type { SrvDeps } from './srv-deps.ts';
import { num } from './srv-helpers.ts';
import { proxyImage, imageCacheDir } from './srv-imgcache.ts';
import { writeLyricCache, allOffsets, getOffset, setOffset, metaCacheInventory, metaCacheDir, ensureDir } from './metacache.ts';
import { coverBytes, pickCover } from './covers.ts';
import {
  fetchVideoInfo,
  searchBvid,
  searchVideos,
} from './bili.ts';
import { account, clearCookie, fetchAccount, getCookie, pollQrLogin, probeAccount, qrSvg, saveUser, startQrLogin } from './bili-auth.ts';
import {
  clearLlmAuth,
  clearNetease,
  neteaseAccount,
  neteaseQrSvg,
  neteaseUserPlaylists,
  pollQrLogin as pollNetease,
  startQrLogin as startNetease,
} from './netease-auth.ts';
import { cacheStats, clearAudioCache } from './audio-cache.ts';
import { pingSources, proxyStatus, readProxyConfig, startWithSubscription, writeProxyConfig, stopProxyChild, clearMihomoFiles } from './mihomo.ts';
import { attachEventsClient, publishEvent, recentEvents } from './events.ts';
import { importOnlineHit, searchOnline, type OnlineHit } from './musicsearch.ts';
import { buildMetaIndex, findMergeTarget } from './trackmerge.ts';
import { albumInfo, artistInfo, artistSongs, backfillCovers, findOnlineArtist } from './platform-info.ts';
import { dbPath } from './db.ts';
import { cleanTitle, normArtist, normForMatch, primaryArtist, stripTrailingTranslationParen } from './match.ts';
import {
  FavError,
  fetchFavorites,
  fetchFolderInfo,
  importFavorites,
  listUserFavFolders,
  parseFavLink,
  parseMediaId,
} from './favimport.ts';
import { cleanBiliTrack, videoLinkHint } from './bilimeta.ts';
import { clearFolderCache, rankAccountFolders } from './favfolders.ts';
import { importFile, indexState, roots, setRoots, startBuildIndex } from './localindex.ts';
import { pickFolder } from './picker.ts';
import { importFolder, previewFolder, scanFolder } from './localfiles.ts';
import { runPool } from './upstream-health.ts';
import { calibrateOne } from './calibrate.ts';
import { importShared, pickUrl, resolveNeteasePlaylist, resolveShared } from './shareimport.ts';
import { hydrateNorms, findLocalByMeta } from './localmatch.ts';
import { lockedCount } from './locks.ts';
import { trackForAudio, factoryReset, readFailedAudioMap } from './repo.ts';
import { backupBeforeReset } from './backup.ts';
import { envProxyUrl } from './net.ts';
import { depsReport } from './deps.ts';
import { neteaseCookie } from './netease-auth.ts';

/** 请求体里的联网命中（单条 / 批量共用同一个规范化口径） */
function onlineHitOf(b: Record<string, unknown>): OnlineHit {
  const s = (v: unknown) => String(v ?? '').trim();
  return {
    source: b.source === 'qq' ? 'qq' : 'netease',
    id: s(b.id),
    title: s(b.title),
    artist: s(b.artist),
    album: s(b.album),
    duration: Number(b.duration) || 0,
    cover: s(b.cover),
    albumId: b.albumId ? s(b.albumId) : undefined,
    albumMid: b.albumMid ? s(b.albumMid) : undefined,
    inst: Boolean(b.inst),
  };
}

/** 读 B 站收藏夹（带登录态）。需要登录时推 SSE 告警 + 403 `{ needLogin: true }`。 */
function readFavoritesOf(db: SrvDeps['db'], mediaId: string, pages: number) {
  const cookie = getCookie(db);
  return (async () => {
    try {
      return await fetchFavorites(mediaId, pages, cookie);
    } catch (err) {
      favToHttp(err, mediaId);
    }
  })();
}

/** FavError → HTTP：需要登录的推一条常驻告警并回 403 `{ needLogin: true }`，其余按上游错误回 */
function favToHttp(err: unknown, mediaId = ''): never {
  if (err instanceof FavError) {
    if (err.needLogin) {
      publishEvent({
        id: 'auth-required',
        type: 'auth.required',
        title: '需要登录 B 站才能读取这个收藏夹',
        subtitle: err.message,
        tone: 'warning',
        ttl: 0,
        payload: { platform: 'bilibili', reason: err.message, code: err.code, mediaId },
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

export function platformRoutes(d: SrvDeps): Route[] {
  const { db } = d;
  return [
    {
      // 手动触发一次封面回填（默认跑全部；后台启动也会自动跑一遍）
      method: 'POST',
      path: '/api/covers/backfill',
      handler: async (ctx) => {
        const limit = ctx.body?.limit ? Math.min(Math.max(num(String(ctx.body.limit), 'limit'), 1), 2000) : undefined;
        const throttleMs = ctx.body?.throttleMs ? num(String(ctx.body.throttleMs), 'throttleMs') : 200;
        return { ok: true, ...(await backfillCovers(db, { limit, throttleMs })) };
      },
    },

    {
      method: 'GET',
      path: '/api/img',
      handler: async (ctx) => {
        const u = ctx.query.u;
        if (!u) throw new HttpError(400, '缺少 u 参数');
        const { buf, mime } = await proxyImage(u);
        return rawResponse(buf, {
          'content-type': mime,
          'cache-control': 'public, max-age=86400',
          'x-content-type-options': 'nosniff',
          'content-security-policy': 'sandbox',
        });
      },
    },

    {
      // 歌词反代：只允许 https://lrclib.net，禁止重定向外跳，限制响应大小
      method: 'GET',
      path: '/api/lyric',
      handler: async (ctx) => {
        const u = ctx.query.u;
        if (!u) throw new HttpError(400, '缺少 u 参数');
        let target: URL;
        try {
          target = new URL(u);
        } catch {
          throw new HttpError(400, 'u 不是合法地址');
        }
        if (target.protocol !== 'https:' || target.hostname !== 'lrclib.net' || (target.port && target.port !== '443')) {
          throw new HttpError(403, '只代理 https://lrclib.net');
        }
        /* 同上：上游歌词接口挂住会占着浏览器连接位，给个 8s 上限，超时如实报 504 */
        let res: Response;
        try {
          res = await fetch(target, {
            headers: { 'user-agent': 'EchoSoda/0.2 (+local)' },
            redirect: 'manual',
            signal: AbortSignal.timeout(8000),
          });
        } catch (err) {
          throw new HttpError(504, `歌词上游超时或不可达：${err instanceof Error ? err.message : String(err)}`);
        }
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          try {
            await res.body?.cancel();
          } catch {
            /* ignore */
          }
          throw new HttpError(502, '上游歌词接口重定向被拒绝');
        }
        if (!res.ok) throw new HttpError(502, `上游歌词接口 ${res.status}`);
        const text = await res.text();
        if (text.length > 2 * 1024 * 1024) throw new HttpError(413, '上游歌词体积异常');
        // 歌词文本也落一份到 data/meta-cache/lyrics（清空音频缓存不会动它）
        try {
          writeLyricCache(`lrclib:${target.pathname}${target.search}`, text);
        } catch {
          /* 缓存失败不影响返回 */
        }
        return rawResponse(Buffer.from(text, 'utf8'), {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, max-age=3600',
          'x-content-type-options': 'nosniff',
        });
      },
    },

    /* ---- 统一账号登录中心（网易云 + B 站） ---- */
    {
      method: 'GET',
      path: '/api/auth/status',
      handler: async () => {
        const ne = neteaseAccount();
        const bl = account(db);
        // B 站有 cookie 就现问一次（顺便校验是否过期）；**只有上游明确回未登录**才清 cookie，
        // 网络抖动 / 风控（unreachable）一律保留登录态（2026-12-12 修：以前一次抖动就把登录清掉了）
        let bili = bl;
        if (bl.loggedIn) {
          const probe = await probeAccount(db).catch(() => ({ state: 'unreachable' as const, message: '探测失败' }));
          if (probe.state === 'ok') saveUser(db, probe.user);
          else if (probe.state === 'expired') {
            clearCookie(db);
            bili = { loggedIn: false, name: '', mid: null, vip: false, avatar: '' };
            // B 站 Cookie 失效：和网易云一样推一条常驻告警（前端双端展示，重新扫码后清除）
            publishEvent({
              id: 'auth-bilibili-expired',
              type: 'auth.expired',
              title: 'B站登录已失效',
              subtitle: '点击重新扫码',
              tone: 'warning',
              ttl: 0,
              payload: { platform: 'bilibili', reason: probe.message || 'Cookie 已失效或被风控' },
            });
          }
          // unreachable：保持原登录态，不推告警（下次请求再试）
        }
        return {
          netease: { loggedIn: ne.loggedIn, name: ne.name, avatar: ne.avatar, uid: ne.uid },
          bilibili: { loggedIn: bili.loggedIn, name: bili.name, avatar: bili.avatar || '', mid: bili.mid, vip: bili.vip },
        };
      },
    },
    {
      /**
       * 登录后列「我的歌单」（建的 + 收藏的，含私密）。
       * 未登录直接回 200 + loggedIn:false（前端据此显示「先扫码登录」），不联网、不报错。
       */
      method: 'GET',
      path: '/api/auth/netease/playlists',
      handler: async () => {
        if (!neteaseCookie()) {
          return { code: 0, data: { loggedIn: false, uid: null, name: '', playlists: [] } };
        }
        return { code: 0, data: await neteaseUserPlaylists() };
      },
    },
    {
      method: 'GET',
      path: '/api/auth/netease/qr',
      handler: async () => ({ code: 0, data: await startNetease(), account: neteaseAccount() }),
    },
    {
      method: 'GET',
      path: '/api/auth/netease/qr/poll',
      handler: async (ctx) => {
        const key = (ctx.query.key || '').trim();
        if (!key) throw new HttpError(400, '缺少 key');
        const r = await pollNetease(key);
        return { code: 0, data: r, account: neteaseAccount() };
      },
    },
    {
      // 规格书 7 的写法：/api/auth/netease/poll（与上面的 qr/poll 等价）
      method: 'GET',
      path: '/api/auth/netease/poll',
      handler: async (ctx) => {
        const key = (ctx.query.key || '').trim();
        if (!key) throw new HttpError(400, '缺少 key');
        const r = await pollNetease(key);
        return { code: 0, data: r, account: neteaseAccount() };
      },
    },
    {
      method: 'GET',
      path: '/api/auth/netease/qr.svg',
      handler: (ctx) => {
        const u = ctx.query.u;
        if (!u) throw new HttpError(400, '缺少 u 参数');
        let svg: string;
        try {
          svg = neteaseQrSvg(u);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        return rawResponse(Buffer.from(svg, 'utf8'), { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' });
      },
    },
    {
      method: 'POST',
      path: '/api/auth/netease/logout',
      handler: () => {
        clearNetease();
        return { code: 0, account: neteaseAccount() };
      },
    },

    {
      method: 'GET',
      path: '/api/deps',
      handler: () => ({ ok: true, ...depsReport() }),
    },

    /* ---- 5GB 音频缓存池 ---- */
    {
      method: 'GET',
      path: '/api/cache/audio/stats',
      handler: () => cacheStats(db),
    },
    {
      method: 'DELETE',
      path: '/api/cache/audio',
      handler: () => ({ ok: true, ...clearAudioCache(db), stats: cacheStats(db) }),
    },

    /* ---- 出厂重置（设置页「清空用户数据」）：库全空 + 登录态 + 各类磁盘缓存 ---- */
    {
      method: 'POST',
      path: '/api/user-data/reset',
      handler: () => {
        // 0) 先留现场：库快照 + auth.json 落到 data/backups/<时间>/，保留最近 3 份。
        //    必须在任何删除动作之前——后面每一条都是不可逆的。
        const backup = backupBeforeReset(db);
        // 1) 磁盘缓存先清（audio-cache.ts 自己会清文件 + audio_blobs 表，顺手推 cache.cleared 事件）
        const freed = clearAudioCache(db);
        // 2) 歌词/封面缓存 + 偏移量文件：整目录删掉重建
        rmSync(metaCacheDir(), { recursive: true, force: true });
        ensureDir(metaCacheDir());
        /**
         * 2.5) 图片字节缓存（`data-service/.cache/img`）：**不在 meta-cache 目录下，老版本重置漏删**
         *      —— 库清空后这堆图只剩孤儿字节（2026-12-13 实测 804 张 / 176 MB）。
         *      重置 = 回到全新状态，缓存也该一起没。被别的进程占着删不掉就跳过，
         *      下一次取图时会自己重建目录（proxyImage 里 mkdirSync recursive）。
         */
        try {
          rmSync(imageCacheDir(), { recursive: true, force: true });
        } catch {
          /* 占用中：跳过，不影响重置 */
        }
        try {
          rmSync(resolve(dirname(dbPath()), 'playlist-covers'), { recursive: true, force: true });
        } catch {
          /* 占用中：跳过，不影响重置 */
        }
        // 3) 库内全部用户/内容数据（含 meta 登录态、订阅、本地目录、回填标记）
        factoryReset(db);
        // 4) mihomo 内核带着旧订阅在跑，先停掉；再删 config.yaml（含节点凭据）与 mihomo.log
        stopProxyChild();
        const mihomo = clearMihomoFiles();
        // 5) 网易云 cookie 与 AI 模型密钥无条件清：过期/异账号/个人密钥不该活过重置
        clearNetease();
        clearLlmAuth();
        try {
          db.exec(`DELETE FROM ai_messages; DELETE FROM ai_threads;`);
        } catch {
          /* ai 表尚未创建时忽略 */
        }
        return {
          ok: true,
          backup: { dir: backup.dir, files: backup.files, pruned: backup.pruned },
          mihomo,
          cleared: { freedBytes: freed.freedBytes, audioFiles: freed.removed },
        };
      },
    },

    /* ---- 内置 mihomo 代理内核 ---- */
    {
      method: 'GET',
      path: '/api/proxy/config',
      handler: () => {
        const cfg = readProxyConfig(db);
        return { ok: true, ...cfg, systemProxy: envProxyUrl() };
      },
    },
    {
      method: 'PUT',
      path: '/api/proxy/config',
      handler: async (ctx) => {
        const subscriptionUrl = String(ctx.body?.subscriptionUrl ?? '').trim();
        const systemFallback = ctx.body?.systemFallback !== undefined ? !!ctx.body.systemFallback : undefined;
        const cfg = writeProxyConfig(db, { subscriptionUrl, systemFallback });
        let applied: { count: number; note: string } | { error: string };
        try {
          // 空订阅也要走一遍：它会停掉已经在跑的内核（否则「清空订阅」之后代理还活着）
          applied = await startWithSubscription(db, cfg.subscriptionUrl);
        } catch (err) {
          applied = { error: err instanceof Error ? err.message : String(err) };
        }
        // 探测放到后台跑：一次内外网探测可能要 10~30s（代理挂时还要等超时），
        // 保存订阅不该把请求卡这么久 —— 前端拿到 status 后会自己轮询。
        const probe = null;
        if (process.env.ECHOSODA_SKIP_PROBE !== '1') {
          void pingSources(db).catch(() => undefined);
        }
        return { ok: true, ...cfg, applied, probe, probing: true, status: await proxyStatus(db) };
      },
    },
    {
      method: 'GET',
      path: '/api/proxy/status',
      handler: async () => proxyStatus(db),
    },
    {
      method: 'POST',
      path: '/api/proxy/ping',
      handler: async () => ({ ok: true, probe: await pingSources(db), status: await proxyStatus(db) }),
    },

    /* ---- 服务端事件推送（解析进度 / 缓存溢出 / 代理与登录告警） ---- */
    {
      method: 'GET',
      path: '/api/events',
      handler: (ctx) => {
        attachEventsClient(ctx.res, corsHeadersFor(ctx.req));
        return { __handled: true };
      },
    },
    {
      method: 'GET',
      path: '/api/events/recent',
      handler: () => ({ ok: true, events: recentEvents() }),
    },

    {
      method: 'GET',
      path: '/api/cover/:ti/info',
      handler: async (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        if (!trackForAudio(db, ti)) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
        const pick = await pickCover(db, ti, { refresh: ctx.query.refresh === '1', offline: ctx.query.offline === '1' });
        return { ok: true, ...pick, meta: metaCacheInventory() };
      },
    },
    {
      /**
       * 封面图（4 级降级链：在线 1:1 → 本地 ID3 → B 站原图 → 404 让前端画渐变）。
       * 图片缓存落在 data/meta-cache/img/，与 5GB 音频池物理分家。
       */
      method: 'GET',
      path: '/api/cover/:ti',
      handler: async (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const got = await coverBytes(db, ti, { refresh: ctx.query.refresh === '1', offline: ctx.query.offline === '1' });
        if (!got) throw new HttpError(404, '这一首没有可用封面（前端用默认渐变占位）');
        return rawResponse(got.buf, {
          'content-type': got.mime,
          'cache-control': 'public, max-age=86400',
          'x-echosoda-cover': got.kind,
          'x-content-type-options': 'nosniff',
          'content-security-policy': 'sandbox',
        });
      },
    },
    {
      method: 'GET',
      path: '/api/meta/offsets',
      handler: () => ({ ok: true, offsets: allOffsets(), ...metaCacheInventory() }),
    },
    {
      method: 'GET',
      path: '/api/meta/offset',
      handler: (ctx) => {
        const ti = num(ctx.query.ti, 'ti');
        return { ok: true, ti, offset: getOffset(ti) };
      },
    },
    {
      /** 单曲歌词偏移量（offsetSec）持久化：落在 data/meta-cache/offsets.json，清空音频缓存不动它 */
      method: 'PUT',
      path: '/api/meta/offset',
      handler: (ctx) => {
        const ti = num(String(ctx.body?.ti ?? ''), 'ti');
        const sec = Number(ctx.body?.offset);
        if (!Number.isFinite(sec)) throw new HttpError(400, 'offset 必须是数字（秒）');
        setOffset(ti, sec);
        return { ok: true, ti, offset: getOffset(ti) };
      },
    },
    {
      method: 'GET',
      path: '/api/local/match',
      handler: (ctx) => {
        const title = String(ctx.query.t || '').trim();
        const artist = String(ctx.query.a || '').trim();
        if (!title || !artist) throw new HttpError(400, 't（曲名）与 a（艺人）都要给，禁止只按歌名匹配');
        hydrateNorms(db, 200);
        const hit = findLocalByMeta(db, title, artist, ctx.query.dur ? num(ctx.query.dur, 'dur') : 0);
        return { ok: true, hit };
      },
    },
    {
      /**
       * 「粘贴链接 → 先校对」：把识别到的收藏夹**查一遍**再给用户看。
       *
       *   · 链接没带 fid（`space.bilibili.com/<mid>/favlist`）→ 这不是某一张收藏夹，
       *     直接把这个人的收藏夹列出来让用户自己挑（收藏夹本来就难找，别再让用户翻页找 id）；
       *   · 带了 fid → 回收藏夹名 / 首数 / 归属 UP / 是否私密，外加前几首的
       *     「原始标题 → 清洗后曲名 / 艺人」对照（清洗用的是导入时同一套规则）。
       */
      method: 'POST',
      path: '/api/import/bili-favorites/preview',
      handler: async (ctx) => {
        const input = String(ctx.body?.url || ctx.body?.mediaId || '').trim();
        if (!input) throw new HttpError(400, '请先粘贴收藏夹链接');
        const link = parseFavLink(input);
        const cookie = getCookie(db);

        if (link.kind === 'video') throw new HttpError(400, videoLinkHint(input) || '这是视频链接，不是收藏夹');
        if (link.kind === 'unknown') {
          throw new HttpError(
            400,
            '没认出这是收藏夹链接：贴 space.bilibili.com/…/favlist?fid=… 这种地址，或直接贴纯数字收藏夹 id'
          );
        }

        if (link.kind === 'space') {
          let r: Awaited<ReturnType<typeof listUserFavFolders>>;
          try {
            r = await listUserFavFolders(link.mid, cookie);
          } catch (err) {
            favToHttp(err);
          }
          return {
            ok: true,
            link: { kind: link.kind, input, mid: link.mid },
            mediaId: '',
            name: r.upper ? `${r.upper} 的收藏夹` : 'B 站收藏夹',
            total: r.folders.reduce((n, f) => n + f.total, 0),
            upper: r.upper,
            folders: r.folders,
            sample: [],
            clean: { total: 0, changed: 0 },
          };
        }

        const mediaId = link.mediaId || parseMediaId(input);
        if (!mediaId) throw new HttpError(400, '收藏夹 id 无效（贴收藏夹链接或纯数字 id）');
        const folder = await readFavoritesOf(db, mediaId, 1);
        const info = await fetchFolderInfo(mediaId, cookie).catch(() => null);
        const sample = folder.items.slice(0, 12).map((m) => {
          const c = cleanBiliTrack(m.title, m.upper);
          return {
            bvid: m.bvid,
            /** 原始投稿标题（用户核对用） */
            raw: m.title,
            /** 清洗后的曲名（= 导入后列表里显示的那个） */
            title: c.title,
            /** 清洗后的艺人 */
            artist: c.artist,
            artistFrom: c.artistFrom,
            uploader: m.upper,
            duration: m.duration,
            changed: c.titleChanged,
          };
        });
        return {
          ok: true,
          link: { kind: link.kind, input, mid: link.mid },
          mediaId: folder.mediaId,
          name: folder.title,
          total: folder.total,
          upper: info?.upper || '',
          private: info?.private ?? false,
          folder: info,
          folders: [],
          sample,
          clean: {
            total: folder.items.length,
            changed: sample.filter((s) => s.changed).length,
          },
        };
      },
    },
    {
      /**
       * B 站收藏夹导入：每首连 bvid 一起写进 source_lock（P1 直链锁定），
       * 落成一张 source='bilibili_fav' 的歌单。
       */
      method: 'POST',
      path: '/api/import/bili-favorites',
      handler: async (ctx) => {
        const input = String(ctx.body?.mediaId || ctx.body?.url || '').trim();
        const link = parseFavLink(input);
        if (link.kind === 'video') throw new HttpError(400, videoLinkHint(input) || '这是视频链接，不是收藏夹');
        if (link.kind === 'space') {
          throw new HttpError(400, '这个链接是「收藏夹列表」，不是某一张收藏夹：先在解析结果里点一张要导入的');
        }
        const mediaId = link.mediaId || parseMediaId(input);
        if (!mediaId) throw new HttpError(400, '收藏夹 id 无效（贴收藏夹链接或纯数字 id）');
        const folder = await readFavoritesOf(db, mediaId, 10);
        const r = importFavorites(db, folder, { name: ctx.body?.name ? String(ctx.body.name) : undefined });
        // 导入后收藏夹首数变了，下次打开登录窗重扫一遍
        clearFolderCache();
        return { ok: true, ...r, total: folder.total, lockedTotal: lockedCount(db) };
      },
    },

    /* ---- B 站后端接口（对齐原型 serve.py / EchoRadio backend 的语义） ---- */
    {
      method: 'GET',
      path: '/api/bs/ping',
      handler: () => ({ ok: 1, name: 'echosoda-data-service', version: '0.1.0', ts: Date.now() }),
    },
    {
      method: 'GET',
      path: '/api/bs/cid',
      handler: async (ctx) => {
        const bvid = (ctx.query.bvid || '').trim();
        if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw new HttpError(400, 'bvid 无效');
        const info = await fetchVideoInfo(bvid);
        return { code: 0, bvid, cid: info.cid, stat: info.stat, title: info.title, owner: info.owner, duration: info.duration };
      },
    },
    {
      method: 'GET',
      path: '/api/bs/qr',
      handler: async (ctx) => {
        const u = ctx.query.u;
        if (!u) throw new HttpError(400, '缺少 u 参数');
        let svg: string;
        try {
          svg = qrSvg(u);
        } catch (err) {
          // 白名单/非法地址这类是调用方问题，按 400 回，不要混成 500
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        return rawResponse(Buffer.from(svg, 'utf8'), { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' });
      },
    },
    {
      method: 'GET',
      path: '/api/bs/login/qrcode',
      handler: async () => ({ code: 0, data: await startQrLogin(db), account: account(db) }),
    },
    {
      method: 'GET',
      path: '/api/bs/login/poll',
      handler: async (ctx) => {
        const key = (ctx.query.key || '').trim();
        if (!key) throw new HttpError(400, '缺少 key');
        const r = await pollQrLogin(db, key);
        return { code: 0, data: r, account: account(db) };
      },
    },
    {
      /**
       * 「我的 B 站收藏夹」：登录后直接列出来，按音乐相关度排序（名称 + 抽样内容双重判定）。
       * 未登录回 200 + loggedIn:false，不联网、不报错；`probe=0` 时只按名称判定（快）。
       */
      method: 'GET',
      path: '/api/bs/fav/folders',
      handler: async (ctx) => {
        const cookie = getCookie(db);
        if (!cookie) {
          return {
            code: 0,
            loggedIn: false,
            account: account(db),
            folders: [],
            probed: 0,
            suggested: null,
            note: '先扫码登录 B 站才能读到你的收藏夹（私密收藏夹只有本人可见）',
          };
        }
        let mid = account(db).mid;
        if (!mid) {
          const me = await fetchAccount(db).catch(() => null);
          if (me) {
            saveUser(db, me);
            mid = me.mid;
          }
        }
        if (!mid) throw new HttpError(400, '还没读到 B 站账号 mid，重新扫码登录一次');
        try {
          const r = await rankAccountFolders(String(mid), cookie, { probe: ctx.query.probe !== '0' });
          return { code: 0, loggedIn: true, account: account(db), ...r };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      method: 'GET',
      path: '/api/bs/login/status',
      handler: async () => {
        const acc = account(db);
        // 有 cookie 就现问一次账号信息；只有明确未登录才清 cookie（抖动/风控保留）
        if (acc.loggedIn) {
          const probe = await probeAccount(db).catch(() => ({ state: 'unreachable' as const, message: '探测失败' }));
          if (probe.state === 'ok') saveUser(db, probe.user);
          else if (probe.state === 'expired') {
            clearCookie(db);
            return { code: 0, account: { loggedIn: false, name: '', mid: null, vip: false, avatar: '' } };
          }
        }
        return { code: 0, account: account(db) };
      },
    },
    {
      method: 'POST',
      path: '/api/bs/login/logout',
      handler: () => {
        clearCookie(db);
        return { code: 0, account: account(db) };
      },
    },
    {
      method: 'POST',
      path: '/api/bilibili/search',
      handler: async (ctx) => {
        const q = String(ctx.body?.query ?? ctx.body?.keyword ?? '').trim();
        if (!q) throw new HttpError(400, 'query 不能为空');
        const limit = ctx.body?.limit ? num(String(ctx.body.limit), 'limit') : 20;
        return { code: 0, data: await searchVideos(q, limit) };
      },
    },
    {
      // 曲目真实统计（点赞 / 评论 / 播放 / 收藏 / 投币 / 分享）
      method: 'GET',
      path: '/api/tracks/:ti/stat',
      handler: async (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const t = trackForAudio(db, ti);
        if (!t) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
        const bvid = /^bili_(BV[0-9A-Za-z]+)$/.exec(t.id || '')?.[1];
        if (!bvid) {
          // 没有 bvid 的曲目：先按标题搜一条再取统计
          const found = await searchBvid(t.t, t.a, t.dur);
          if (!found) return { code: 0, ti, bvid: null, stat: null, reason: '没有匹配到 B 站视频' };
          const info = await fetchVideoInfo(found);
          return { code: 0, ti, bvid: found, cid: info.cid, stat: info.stat, title: info.title, owner: info.owner };
        }
        const info = await fetchVideoInfo(bvid);
        return { code: 0, ti, bvid, cid: info.cid, stat: info.stat, title: info.title, owner: info.owner };
      },
    },

    /* ---- 本地文件夹 / 外部歌单导入 ---- */
    {
      // 拉系统「选择文件夹」对话框，返回绝对路径（取消时 path 为空串）
      method: 'POST',
      path: '/api/fs/pick-folder',
      handler: async () => {
        try {
          const r = await pickFolder();
          return { ok: true, ...r };
        } catch (err) {
          const status = (err as Error & { status?: number }).status ?? 500;
          throw new HttpError(status, err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      // 本地搜索索引的目录（不写死）：查看当前 roots + 索引状态
      method: 'GET',
      path: '/api/fs/roots',
      handler: () => {
        const indexed = (db.prepare(`SELECT COUNT(*) AS c FROM local_index`).get() as { c: number }).c;
        return { ok: true, roots: roots(db), indexed, state: indexState(db) };
      },
    },
    {
      // 设置本地搜索索引目录，随后后台重建索引
      method: 'PUT',
      path: '/api/fs/roots',
      handler: (ctx) => {
        const list = Array.isArray(ctx.body?.roots) ? ctx.body.roots.map((x: unknown) => String(x)) : [];
        const r = setRoots(db, list);
        const st = r.roots.length ? startBuildIndex(db) : indexState(db);
        return { ok: true, ...r, state: st };
      },
    },
    {
      // 手动触发一次索引重建（增量：mtime 未变不重读标签）
      method: 'POST',
      path: '/api/fs/index',
      handler: () => {
        const st = startBuildIndex(db);
        return { ok: true, state: st };
      },
    },
    {
      // 单文件入库（搜索命中本地文件点播放时用）：按 local_path 去重
      method: 'POST',
      path: '/api/fs/import-file',
      handler: (ctx) => {
        const p = String(ctx.body?.path || '').trim();
        if (!p) throw new HttpError(400, 'path 不能为空');
        try {
          return { ok: true, ...importFile(db, p) };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      // 只扫不入库：先告诉用户「这个文件夹里找到 N 首、其中 M 首已导入」
      method: 'POST',
      path: '/api/import/folder/preview',
      handler: async (ctx) => {
        const p = String(ctx.body?.path || '').trim();
        if (!p) throw new HttpError(400, 'path 不能为空');
        try {
          return { ok: true, ...(await previewFolder(db, p)) };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      // 导入前校准：扫描文件夹，对前 N 首按网易云结果校准艺人/专辑（不落库，返回 map 供导入时用）
      method: 'POST',
      path: '/api/import/folder/calibrate',
      handler: async (ctx) => {
        const p = String(ctx.body?.path || '').trim();
        if (!p) throw new HttpError(400, 'path 不能为空');
        try {
          const limit = Math.min(Math.max(ctx.body?.limit ? num(String(ctx.body.limit), 'limit') : 30, 1), 200);
          const scan = await scanFolder(p, limit);
          const meta: Record<string, { artist: string; album: string }> = {};
          const changes: Array<{ path: string; title: string; from: { artist: string; album: string }; to: { artist: string; album: string } }> = [];
          let changed = 0;
          await runPool(scan.files, {
            concurrency: 4,
            worker: async (f) => {
              const got = await calibrateOne(f.title, f.artist, f.duration);
              if (got && (got.artist !== f.artist || got.album !== f.album)) {
                meta[f.path] = got;
                changed++;
                if (changes.length < 20) changes.push({ path: f.path, title: f.title, from: { artist: f.artist, album: f.album }, to: { artist: got.artist, album: got.album } });
              }
            },
          });
          return { ok: true, name: basename(scan.dir) || '本地歌单', total: scan.files.length, changed, changes, meta };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      // 导入一个文件夹成一个歌单（递归扫音频文件，读标签后入库）；可带导入前校准的 meta 覆盖
      method: 'POST',
      path: '/api/import/folder',
      handler: async (ctx) => {
        const p = String(ctx.body?.path || '').trim();
        if (!p) throw new HttpError(400, 'path 不能为空');
        try {
          const calibrated = ctx.body?.calibrated && typeof ctx.body.calibrated === 'object' ? (ctx.body.calibrated as Record<string, { artist: string; album: string }>) : undefined;
          return { ok: true, ...(await importFolder(db, p, String(ctx.body?.name || ''), undefined, calibrated)) };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      // 只解析不落库：弹窗上先给用户看一眼「识别到哪个歌单、几首」
      method: 'POST',
      path: '/api/import/share/preview',
      handler: async (ctx) => {
        const text = String(ctx.body?.url || ctx.body?.text || '');
        if (!pickUrl(text)) throw new HttpError(400, '没有识别到链接');
        try {
          const pl = await resolveShared(text);
          return {
            ok: true,
            provider: pl.provider,
            id: pl.id,
            name: pl.name,
            total: pl.total,
            cover: pl.cover,
            sample: pl.songs.slice(0, 20).map((s) => `${s.title} - ${s.artist}`),
          };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      // 解析 + 落库：生成一份新歌单
      method: 'POST',
      path: '/api/import/share',
      handler: async (ctx) => {
        const text = String(ctx.body?.url || ctx.body?.text || '');
        if (!pickUrl(text)) throw new HttpError(400, '没有识别到链接');
        let pl;
        try {
          pl = await resolveShared(text);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        try {
          return { ok: true, ...importShared(db, pl), cover: pl.cover };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      },
    },

    {
      /**
       * 登录后从「我的网易云歌单」里导一张（带 Cookie，私密歌单也读得到）。
       * 前端在「账号登录 → 网易云」里列歌单让用户勾选，逐个调这里。
       */
      method: 'POST',
      path: '/api/import/netease-playlist',
      handler: async (ctx) => {
        const id = String(ctx.body?.id ?? '').trim();
        if (!/^\d+$/.test(id)) throw new HttpError(400, 'id 必须是网易云歌单的数字 id');
        const cookie = neteaseCookie();
        let pl;
        try {
          pl = await resolveNeteasePlaylist(id, cookie);
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
        const name = ctx.body?.name ? String(ctx.body.name).slice(0, 80) : pl.name;
        try {
          return { ok: true, ...importShared(db, { ...pl, name }), cover: pl.cover, total: pl.total };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      },
    },

    {
      /**
       * 「哪些上游歌单/收藏夹已经导过了」——登录窗里的选择器据此标「已导入」并改成「更新」语义。
       * 只读本地 playlist_origin，不联网。
       */
      method: 'GET',
      path: '/api/import/origins',
      handler: () => {
        const items = db
          .prepare(
            `SELECT o.playlist_id AS playlistId, o.source, o.ext_id AS extId, o.title,
                    o.last_import_at AS lastImportAt, p.title AS playlistTitle,
                    (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = o.playlist_id) AS tracks
             FROM playlist_origin o JOIN playlists p ON p.id = o.playlist_id
             ORDER BY o.last_import_at DESC`
          )
          .all() as Array<{ playlistId: number; source: string; extId: string; title: string; lastImportAt: string; playlistTitle: string; tracks: number }>;
        return { ok: true, items };
      },
    },

    {
      method: 'GET',
      path: '/api/search/web',
      handler: async (ctx) => {
        const q = (ctx.query.q || '').trim();
        if (!q) throw new HttpError(400, 'q 不能为空');
        const rawLimit = ctx.query.limit ? num(ctx.query.limit, 'limit') : 30;
        const limit = Math.min(Math.max(rawLimit, 1), 50);
        const rawOffset = ctx.query.offset ? num(ctx.query.offset, 'offset') : 0;
        const offset = Math.min(Math.max(rawOffset, 0), 2000);
        const artistId = (ctx.query.artistId || '').trim();

        const idx = buildMetaIndex(db);
        const failedMap = readFailedAudioMap(db);
        const dupStmt = db.prepare(
          `SELECT ti FROM tracks WHERE lower(title) = lower(?) AND lower(artist) = lower(?)
           ORDER BY (local_path IS NOT NULL AND local_path <> '') DESC, ti ASC LIMIT 1`
        );
        const withTi = (h: OnlineHit & { ti?: number }): OnlineHit & { ti?: number } => {
          let ti = h.ti;
          if (ti === undefined) {
            const merged = findMergeTarget(idx, h.title, h.artist, h.duration, 'external-import');
            if (merged) ti = merged.ti;
            else {
              const dup = dupStmt.get(h.title, h.artist) as { ti: number } | undefined;
              if (dup) ti = dup.ti;
            }
          }
          if (ti === undefined) return h;
          const noAudio = failedMap.get(ti) || h.noAudio;
          return noAudio ? { ...h, ti, noAudio } : { ...h, ti };
        };

        // 指定了艺人 id 的翻页请求：直接走艺人全量单曲分页
        if (artistId && /^\d+$/.test(artistId)) {
          const ar = await artistSongs(db, { id: artistId, name: q, offset, limit });
          return {
            q,
            netease: ar.songs.map(withTi),
            qq: [],
            errors: [],
            hasMore: ar.more,
            total: ar.total,
            artistId: ar.artistId,
          };
        }

        // 首屏未指定 artistId 时，并行探测是否精准搜到了某位歌手
        const [r, matchedArtist] = await Promise.all([
          searchOnline(q, limit, offset),
          offset === 0 ? findOnlineArtist(q) : Promise.resolve(null),
        ]);

        let netease = r.netease;
        let hasMore = Boolean(r.hasMore);
        let total = Number(r.total || 0);
        let resolvedArtistId: string | undefined;

        if (matchedArtist?.id && offset === 0) {
          const ar = await artistSongs(db, { id: matchedArtist.id, name: matchedArtist.name, offset: 0, limit: 50 });
          if (ar.songs.length) {
            const merged: OnlineHit[] = [];
            const seenKey = new Set<string>();
            const seenMeta: Array<{ k: string; d: number }> = [];
            const pushUnique = (h: OnlineHit) => {
              const idKey = `${h.source}:${h.id}`;
              if (seenKey.has(idKey)) return;
              const mk = `${normForMatch(cleanTitle(h.title))}|${normArtist(stripTrailingTranslationParen(primaryArtist(h.artist)))}`;
              const dur = Number(h.duration || 0);
              const dupMeta = seenMeta.some((x) => x.k === mk && (!x.d || !dur || Math.abs(x.d - dur) <= 8));
              if (dupMeta) return;
              seenKey.add(idKey);
              seenMeta.push({ k: mk, d: dur });
              merged.push(h);
            };
            for (const s of ar.songs) pushUnique(s);
            for (const s of r.netease) pushUnique(s);
            netease = merged;
            resolvedArtistId = ar.artistId;
            hasMore = ar.more || hasMore;
            if (ar.total > total) total = ar.total;
          }
        }

        return {
          ...r,
          netease: netease.map(withTi),
          qq: r.qq.map(withTi),
          hasMore,
          total,
          ...(matchedArtist ? { artist: matchedArtist } : {}),
          ...(resolvedArtistId ? { artistId: resolvedArtistId } : {}),
        };
      },
    },
    {
      // 歌手全量单曲分页（免登录：网易云 /api/v1/artist/songs，QQ 搜索兜底）
      method: 'GET',
      path: '/api/artist/songs',
      handler: async (ctx) => {
        const name = (ctx.query.name || '').trim();
        const id = (ctx.query.id || '').trim();
        if (!name && !id) throw new HttpError(400, 'name 或 id 至少给一个');
        const offset = ctx.query.offset ? Math.max(0, num(ctx.query.offset, 'offset')) : 0;
        const limit = ctx.query.limit ? Math.min(Math.max(num(ctx.query.limit, 'limit'), 1), 100) : 50;
        return { ok: true, ...(await artistSongs(db, { name, id, offset, limit })) };
      },
    },
    {
      method: 'POST',
      path: '/api/search/web/add',
      handler: async (ctx) => {
        const hit = onlineHitOf(ctx.body || {});
        return { ok: true, ...(await importOnlineHit(db, hit)) };
      },
    },
    {
      /**
       * 批量入库（歌手页 / 专辑页「播放全部」用）：一次请求把整张平台目录写进曲库，
       * 返回每条 { ti, existed }。逐条走同一个 importOnlineHit（去重口径一致）。
       */
      method: 'POST',
      path: '/api/search/web/add-batch',
      handler: async (ctx) => {
        const raw: unknown[] = Array.isArray(ctx.body?.hits) ? ctx.body!.hits : [];
        if (!raw.length) throw new HttpError(400, 'hits 不能为空');
        if (raw.length > 200) throw new HttpError(400, '一次最多 200 首');
        const items: Array<{ ti: number; existed: boolean }> = [];
        for (const b of raw) {
          const hit = onlineHitOf(b as Record<string, unknown>);
          if (!hit.id || !hit.title) continue;
          items.push(await importOnlineHit(db, hit));
        }
        return { ok: true, items };
      },
    },
    {
      // 保存用户自定义歌词（Track Inspector 自定义 LRC 落盘缓存）
      method: 'POST',
      path: '/api/tracks/:ti/lyric',
      handler: (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const lrc = String(ctx.body?.lrc || '').trim();
        if (!lrc) throw new HttpError(400, 'lrc 不能为空');
        if (lrc.length > 512 * 1024) throw new HttpError(413, '歌词文本过大');
        writeLyricCache(`user:ti:${ti}`, lrc);
        return { ok: true, ti };
      },
    },
    {
      // 艺人真实信息（头像/简介来自网易云；粉丝数免费接口不提供，恒为 0，不造假）
      method: 'GET',
      path: '/api/artist/info',
      handler: async (ctx) => {
        const name = (ctx.query.name || '').trim();
        if (!name) throw new HttpError(400, 'name 不能为空');
        return await artistInfo(db, name);
      },
    },
    {
      // 专辑真实信息（发行时间/简介/封面/完整曲目表：网易云专辑搜索优先，QQ 专辑详情兜底）
      // 两种入口：?name=&artist=（按名找）或 ?id=<网易云专辑 id>（歌手页专辑网格直接进）
      method: 'GET',
      path: '/api/album/info',
      handler: async (ctx) => {
        const name = (ctx.query.name || '').trim();
        const id = String(ctx.query.id || '').trim();
        if (!name && !id) throw new HttpError(400, 'name 或 id 至少给一个');
        return await albumInfo(db, name, (ctx.query.artist || '').trim(), id);
      },
    },
  ];
}
