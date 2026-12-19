/**
 * 音源/流媒体域路由：/api/audio /api/stream /api/local-audio /api/audio-proxy /api/audio-url
 * /api/tracks/:ti/bind-source /api/tracks/:ti/lock /api/locks/heal /api/playback/abort /api/route/plan。
 */
import { HttpError } from './http.ts';
import type { Route } from './http.ts';
import type { SrvDeps } from './srv-deps.ts';
import { num, playEpochOf } from './srv-helpers.ts';
import { abortActivePlayback, beginPlayJob } from './playjob.ts';
import { resolveByBvid, resolveByBvidCid, streamStillValid } from './bili.ts';
import { invalidateBlob } from './audio-cache.ts';
import { clearLock, getLock, lockedCount, readLockRow, setLock } from './locks.ts';
import { localPathOf } from './localfiles.ts';
import { healAnchors } from './playlistops.ts';
import { classifyRouteLanguage, planFor, RUNG_LABEL } from './planb.ts';
import { trackForAudio, readAudioCache, writeAudioCache, RESOLVER_VERSION } from './repo.ts';
import { ensureStream, preemptPrefetch, prefetchStream, rethrowPlaybackAbort, type StreamInfo } from './srv-audio-resolve.ts';
import { audioHealth } from './audio-health.ts';
import { audioFileForTrack, recognizerState, recognizeFile } from './recognize.ts';

export function audioRoutes(d: SrvDeps): Route[] {
  const { db } = d;
  return [
    /* ---- 音源健康面板（P3）：各源最近解析成败 / 缓存池 / 锁定，纯本地计算 ---- */
    {
      method: 'GET',
      path: '/api/audio/health',
      handler: () => ({ ok: true, ...audioHealth(db) }),
    },

    /**
     * 对某一首已有的本地音频做识曲（ti 版，走 ACRCloud / AcoustID 兜底 provider）。
     * 只读：不写库。实时麦克风 / 双引擎识曲见 routes-recognize.ts 的 /api/recognize/*。
     */
    {
      method: 'POST',
      path: '/api/recognize',
      handler: async (ctx) => {
        const ti = num(ctx.body?.ti, 'ti');
        if (!trackForAudio(db, ti)) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
        const state = await recognizerState();
        if (!state.ready) return { ok: false, configured: false, hint: state.hint };
        const audio = audioFileForTrack(db, ti);
        if (!audio) return { ok: false, configured: true, hint: '这一首还没有本地音频（先播一次，或从文件夹导入）' };
        const result = await recognizeFile(audio.file);
        return { ok: Boolean(result), configured: true, via: audio.via, result };
      },
    },

    /* ---- 音源：真播（B 站 DASH 音频代理） ---- */
    {
      method: 'GET',
      path: '/api/audio/:ti',
      handler: (ctx) => d.proxyAudio(ctx, num(ctx.params.ti, 'ti'), ctx.query.refresh === '1'),
    },
    {
      /**
       * 音源地址查询（前端播放引擎用）：返回一个「可以喂给 <audio> 的本站地址」。
       *
       *   ?prefetch=1   只通知后端提前解析并缓存，立即返回 pending:true
       *   ?refresh=1    强制重解析（链接过期 / CDN 节点抽风时，前端第 1 次自愈）
       *   ?fallback=1   跳过 B 站主源，只走网易云 / QQ 备用链（前端第 2 次自愈）
       *
       * 返回的 url 永远指向本站 /api/audio/:ti（同源、带 Referer、支持 Range），
       * 带一个 `v=<expiresAt>` 缓存键：换过流地址后 <audio> 不会复用浏览器里失败的那条。
       */
      method: 'GET',
      path: '/api/stream/:ti',
      handler: async (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const refresh = ctx.query.refresh === '1';
        const fallback = ctx.query.fallback === '1';
        const prefetch = ctx.query.prefetch === '1';
        if (!trackForAudio(db, ti) && !localPathOf(db, ti)) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
        const localFile = localPathOf(db, ti);
        if (localFile) {
          // 本地导入的曲目：磁盘直读，0 流量
          const t0 = trackForAudio(db, ti);
          return {
            ok: true,
            ti,
            url: `/api/local-audio/${ti}`,
            quality: '本地文件',
            source: 'local',
            duration: t0?.dur ?? 0,
            cached: true,
            fromDisk: true,
            resolved: false,
          };
        }
        if (prefetch) {
          prefetchStream(db, ti);
          const row = readAudioCache(db, ti);
          return {
            ok: true,
            ti,
            pending: true,
            cached: Boolean(row?.stream_url && streamStillValid(row.expires_at)),
          };
        }
        // 单槽位抢占：这一首开始解析，上一首的解析/子进程/写流全部立刻中止（规格书 v2 第四节）
        preemptPrefetch(ti);
        const job = beginPlayJob(playEpochOf(ctx), ti);
        const before = readAudioCache(db, ti);
        const wasCached = Boolean(!refresh && before?.stream_url && streamStillValid(before.expires_at) && Number(before?.resolver_version || 0) >= RESOLVER_VERSION);
        let s: StreamInfo;
        try {
          s = await ensureStream(db, ti, refresh, { skipBili: fallback, signal: job.ac.signal });
        } catch (err) {
          rethrowPlaybackAbort(err);
        }
        // cached = 这次**没有**打外网（本地文件 / 本地索引命中 / 5GB 池 / 库里直链仍有效）
        const row = readAudioCache(db, ti);
        const t = trackForAudio(db, ti);
        const lock = getLock(db, ti);
        return {
          ok: true,
          ti,
          url:
            s.via === 'local-index'
              ? `/api/audio/${ti}`
              : s.cached
                ? `/api/audio/${ti}`
                : `/api/audio/${ti}?v=${encodeURIComponent(row?.expires_at || '0')}&ep=${job.epoch}`,
          quality: s.quality,
          source: s.source,
          duration: t?.dur ?? 0,
          bvid: row?.bvid ?? lock?.bvid ?? null,
          cid: row?.cid ?? lock?.cid ?? null,
          expiresAt: row?.expires_at ?? null,
          cached: s.cached || wasCached,
          fromDisk: s.cached,
          resolved: !wasCached && !s.cached,
          /** 增量补丁：这一首走了哪一档（local-index = P0 本地命中；locked = P1 直链锁定） */
          via: s.via,
          inst: Boolean(t?.inst),
          locked: Boolean(lock?.locked),
          localHit: s.via === 'local-index' ? { path: s.localPath || '', title: t?.t || '' } : null,
          fallback,
        };
      },
    },
    {
      method: 'GET',
      path: '/api/audio/:ti/info',
      handler: async (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const row = readAudioCache(db, ti);
        try {
          const s = await ensureStream(db, ti);
          const fresh = readAudioCache(db, ti);
          return {
            available: true,
            ti,
            bvid: fresh?.bvid ?? null,
            cid: fresh?.cid ?? null,
            quality: s.quality,
            source: fresh?.source ?? s.source,
            expiresAt: fresh?.expires_at ?? null,
            cached: Boolean(row?.stream_url && streamStillValid(row.expires_at)),
          };
        } catch (err) {
          return {
            available: false,
            ti,
            reason: err instanceof Error ? err.message : String(err),
            cached: false,
          };
        }
      },
    },
    {
      method: 'POST',
      path: '/api/audio/:ti/refresh',
      handler: async (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const s = await ensureStream(db, ti, true);
        return { ok: true, quality: s.quality, source: s.source };
      },
    },
    {
      /**
       * 手动绑定 / 替换某首曲目的 B 站音源（冷门歌自动匹配不准时的兜底口子）。
       * body: `{ bvid }` 绑定并立即解析；`{ clear: true }` 解除绑定回到自动匹配。
       */
      method: 'POST',
      path: '/api/tracks/:ti/bind-source',
      handler: async (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const bvid = String(ctx.body?.bvid || '').trim();
        const clear = ctx.body?.clear === true || bvid === '';
        if (!trackForAudio(db, ti)) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
        if (clear) {
          invalidateBlob(db, ti);
          writeAudioCache(db, { ti, bvid: null, cid: null, streamUrl: null, quality: null, expiresAt: null, failedReason: null, source: null });
          clearLock(db, ti); // 解绑 = 用户主动换源，锁定一并解除
          return { ok: true, ti, bvid: null, cleared: true, locked: false, url: `/api/audio/${ti}` };
        }
        if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw new HttpError(400, 'bvid 无效（形如 BV1xx411c7mD）');
        let r;
        try {
          r = await resolveByBvid(bvid);
        } catch (err) {
          throw new HttpError(502, `这个 BV 号解析不出音频流：${err instanceof Error ? err.message : String(err)}`);
        }
        invalidateBlob(db, ti);
        writeAudioCache(db, {
          ti,
          bvid: r.bvid,
          cid: r.cid,
          streamUrl: r.streamUrl,
          quality: r.quality,
          expiresAt: r.expiresAt,
          failedReason: null,
          source: 'bili',
        });
        return {
          ok: true,
          ti,
          bvid: r.bvid,
          cid: r.cid,
          quality: r.quality,
          expiresAt: r.expiresAt,
          url: `/api/audio/${ti}?v=${encodeURIComponent(r.expiresAt)}`,
        };
      },
    },

    /* ---- 播放任务：切歌即掐断（规格书 v2 第四节） ---- */
    {
      method: 'POST',
      path: '/api/playback/abort',
      handler: () => {
        abortActivePlayback('CLIENT_ABORT');
        return { ok: true, aborted: true };
      },
    },

    /* ---- 增量补丁：B 站直链锁定 / 锚点校准 ---- */
    {
      method: 'GET',
      path: '/api/tracks/:ti/lock',
      handler: (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        if (!trackForAudio(db, ti)) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
        const row = readLockRow(db, ti);
        return {
          ok: true,
          ti,
          locked: Boolean(row?.locked && row.bvid),
          source: row ? { type: row.sourceType, bvid: row.bvid, cid: row.cid } : null,
          updatedAt: row?.updatedAt ?? null,
        };
      },
    },
    {
      /**
       * 锁定 / 换绑 B 站直链。body: `{ bvid, cid? }` 锁定；`{ clear: true }` = 用户主动「搜索其他版本」。
       * 锁定后播放只认这个 bvid，不再拿歌名全网重搜（增量补丁 P1）。
       */
      method: 'POST',
      path: '/api/tracks/:ti/lock',
      handler: (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        if (!trackForAudio(db, ti)) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
        if (ctx.body?.clear === true) {
          clearLock(db, ti);
          invalidateBlob(db, ti);
          writeAudioCache(db, { ti, bvid: null, cid: null, streamUrl: null, quality: null, expiresAt: null, failedReason: null, source: null });
          return { ok: true, ti, locked: false, cleared: true };
        }
        const bvid = String(ctx.body?.bvid || '').trim();
        if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw new HttpError(400, 'bvid 无效（形如 BV1xx411c7mD）');
        const cid = ctx.body?.cid !== undefined && ctx.body?.cid !== null ? num(String(ctx.body.cid), 'cid') : null;
        invalidateBlob(db, ti);
        writeAudioCache(db, { ti, bvid: null, cid: null, streamUrl: null, quality: null, expiresAt: null, failedReason: null, source: null });
        const lock = setLock(db, { ti, bvid, cid });
        return { ok: true, ti, locked: true, source: { type: lock.sourceType, bvid: lock.bvid, cid: lock.cid } };
      },
    },
    {
      /**
       * 锚点校准（一次性）：库里所有 `bili_<bvid>` 但 `source_lock` 没记录的曲目补上锁。
       * 从 EchoRadio 迁库进来的那批 B 站曲目只有 `tracks.id = bili_BV…`、没有锁行，
       * 播放时会退化成「按歌名全网重搜」；跑一次这里就把锚点补回来。
       */
      method: 'POST',
      path: '/api/locks/heal',
      handler: () => ({ ok: true, ...healAnchors(db), lockedTotal: lockedCount(db) }),
    },

    /* ---- 路由口径自检（语言判定 + 顺位表，纯本地计算） ---- */
    {
      method: 'GET',
      path: '/api/route/plan',
      handler: (ctx) => {
        const t = (ctx.query.t || '').trim();
        const a = (ctx.query.a || '').trim();
        const lang = classifyRouteLanguage(t, a);
        return { ok: true, lang, ladder: planFor(lang).map((r) => ({ rung: r, label: RUNG_LABEL[r] })) };
      },
    },

    /* ---- 本地曲目的音源（磁盘读取 + Range） ---- */
    {
      method: 'GET',
      path: '/api/local-audio/:ti',
      handler: (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const p = localPathOf(db, ti);
        if (!p) throw new HttpError(404, `ti=${ti} 不是本地曲目`);
        return d.streamLocalFile(ctx, p);
      },
    },

    /* ---- 已知 bvid/cid 的直连音源（原型 /api/audio-proxy?bvid=&cid=） ---- */
    {
      method: 'GET',
      path: '/api/audio-proxy',
      handler: async (ctx) => {
        const bvid = (ctx.query.bvid || '').trim();
        if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw new HttpError(400, 'bvid 无效');
        const cid = ctx.query.cid ? num(ctx.query.cid, 'cid') : undefined;
        const r = await resolveByBvidCid(bvid, cid);
        return d.proxyStream(ctx, r.streamUrl, r.quality);
      },
    },
    {
      method: 'GET',
      path: '/api/audio-url',
      handler: async (ctx) => {
        const bvid = (ctx.query.bvid || '').trim();
        if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw new HttpError(400, 'bvid 无效');
        const cid = ctx.query.cid ? num(ctx.query.cid, 'cid') : undefined;
        const r = await resolveByBvidCid(bvid, cid);
        return { code: 0, bvid: r.bvid, cid: r.cid, quality: r.quality, expiresAt: r.expiresAt };
      },
    },
  ];
}
