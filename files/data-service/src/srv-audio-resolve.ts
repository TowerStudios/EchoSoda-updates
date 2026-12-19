/**
 * 播放判定顺位（增量补丁 三节速查，按顺序短路）：
 *   1) P0 本地：显式 local_path → 本地索引双命中（cleanTitle+cleanArtist）→ 5GB 音频缓存池
 *   2) P1 锁定：source_lock 里 locked=1 且有 bvid → 只按这个 bvid 取流
 *      （失效才回退方案 B，并推 StatusFeed 告警）
 *   3) P2 方案 B 多语种路由
 *
 * 早退的几档都不写 audio_cache：它们是「直接就能出声」的路径，不需要解析缓存。
 * 从 server.ts 原样搬出；db 由调用方传入（server.ts 单例或 selftest 临时库皆可）。
 */
import { HttpError } from './http.ts';
import { cleanOf } from './clean.ts';
import { cachedBlob, invalidateBlob } from './audio-cache.ts';
import { localPathOf } from './localfiles.ts';
import { findLocalByMeta } from './localmatch.ts';
import { getLock, noteLockFailure } from './locks.ts';import { resolveByBvidCid, streamStillValid } from './bili.ts';
import { resolveBySourceAffinity, resolvePlanB, reportResolveFailure } from './planb.ts';
import { publishEvent } from './events.ts';
import { readAudioCache, writeAudioCache, failureFresh, trackForAudio, RESOLVER_VERSION } from './repo.ts';import { PlaybackAborted } from './playjob.ts';
import type { Db } from './db.ts';

export interface StreamInfo {
  url: string;
  quality: string;
  source: string;
  /** 命中 5GB 本地缓存：这一首不需要再打外网 */
  cached: boolean;
  /**
   * 这一首最终走了哪一档（增量补丁 三节的判定顺位）：
   *   local-file  显式本地导入（tracks.local_path）
   *   local-index P0：本地索引按 cleanTitle+cleanArtist 双命中（歌单内本地音乐绝对优先）
   *   audio-cache P0：5GB 音频缓存池
   *   locked      P1：B 站直链锁定（只认 bvid，绝不重搜）
   *   plan-b      P2：方案 B 多语种路由
   */
  via: 'local-file' | 'local-index' | 'audio-cache' | 'locked' | 'plan-b';
  /** local-file / local-index 时的磁盘路径（proxyAudio 直读它） */
  localPath?: string;
  /** 该曲目是否处于 B 站直链锁定态 */
  locked?: boolean;
}

export interface EnsureOpts {
  /** 备用源档：跳过 B 站（前端第 2 次自愈重试的 fallback 档） */
  skipBili?: boolean;
  /** 本次播放任务的信号：切歌时被 abort，内部 fetch / yt-dlp 立刻收手 */
  signal?: AbortSignal;
}

/**
 * 引用计数单飞协调器（Ref-Counted Single-Flight）：
 *   · 同一 key 的并发请求共享一次外网解析；
 *   · 单个调用方取消（signal.abort）只让该调用方立即收到 PlaybackAborted，
 *     只有当「所有挂在该单飞任务上的调用方」都取消时才中止底层上游请求，避免误伤并发等待者。
 */
interface Flight<T> {
  promise: Promise<T>;
  ac: AbortController;
  waiters: number;
}
const inflight = new Map<string, Flight<StreamInfo>>();

function attachFlight<T>(flight: Flight<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(new PlaybackAborted('TRACK_SWITCHED'));
  flight.waiters += 1;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const release = (wasAborted: boolean): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      flight.waiters = Math.max(0, flight.waiters - 1);
      if (wasAborted && flight.waiters === 0) {
        try {
          flight.ac.abort('ALL_CALLERS_ABORTED');
        } catch {
          /* ignore */
        }
      }
    };
    const onAbort = (): void => {
      release(true);
      reject(new PlaybackAborted('TRACK_SWITCHED'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    flight.promise.then(
      (val) => {
        release(false);
        resolve(val);
      },
      (err) => {
        release(false);
        reject(err);
      }
    );
  });
}

let activePrefetch: { ti: number; ac: AbortController } | null = null;

function cancelPrefetchIfOther(ti: number): void {
  if (activePrefetch && activePrefetch.ti !== ti) {
    try {
      activePrefetch.ac.abort('PREEMPTED_BY_PLAYBACK');
    } catch {
      /* ignore */
    }
    activePrefetch = null;
  }
}

export async function ensureStream(db: Db, ti: number, force = false, opts: EnsureOpts = {}): Promise<StreamInfo> {
  const t = trackForAudio(db, ti);
  if (!t) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
  const meta = cleanOf(db, ti);

  // ── P0-a 显式本地导入（用户从文件夹导入过的那首）
  const localFile = localPathOf(db, ti);
  if (localFile) {
    return { url: '', quality: '本地文件', source: 'local', cached: true, via: 'local-file', localPath: localFile };
  }

  // ── P0-b 本地索引双命中：歌单里这首歌本地已经有文件，直接播本地，绝不触发在线解析
  if (meta) {
    const hit = findLocalByMeta(db, meta.cleanTitle, meta.cleanArtist, t.dur);
    if (hit) {
      return { url: '', quality: '本地文件', source: 'local', cached: true, via: 'local-index', localPath: hit.path };
    }
  }

  // ── P0-c 5GB 音频缓存池（按 ti 命中；force=true 强制刷新时跳过并作废旧缓存体）
  const blob = cachedBlob(db, ti);
  if (blob) {
    if (!force && blob.resolverVersion >= RESOLVER_VERSION) return { url: '', quality: blob.quality, source: blob.source, cached: true, via: 'audio-cache' };
    invalidateBlob(db, ti);
  }

  const row = readAudioCache(db, ti);
  // 规格书 v2 2.3：旧规则解析出来的直链一律当脏缓存，重新解析
  const rowVersionOk = Number(row?.resolver_version || 0) >= RESOLVER_VERSION;
  const rowFresh = Boolean(row?.stream_url && streamStillValid(row.expires_at) && rowVersionOk);

  // ── P1 B 站直链锁定：只认绑定的 bvid（先复用未过期的同 bvid 直链，避免 /api/stream + /api/audio 打两次 B 站）
  const lock = getLock(db, ti);
  if (lock?.bvid && !opts.skipBili) {
    if (!force && rowFresh && row?.bvid === lock.bvid) {
      return { url: row.stream_url as string, quality: row.quality || '', source: 'bili', cached: false, via: 'locked', locked: true };
    }
    const lockKey = `${ti}:locked:${lock.bvid}${force ? ':force' : ''}`;
    const existingLock = inflight.get(lockKey);
    if (existingLock) return attachFlight(existingLock, opts.signal);
    const lockAc = new AbortController();
    const lockPromise = (async (): Promise<StreamInfo> => {
      try {
        const r = await resolveByBvidCid(lock.bvid!, lock.cid ?? undefined, lockAc.signal);
        writeAudioCache(db, {
          ti,
          bvid: r.bvid,
          cid: r.cid,
          streamUrl: r.streamUrl,
          quality: r.quality,
          expiresAt: r.expiresAt,
          failedReason: null,
          source: 'bilibili-locked',
          sourceId: r.bvid,
        });
        return { url: r.streamUrl, quality: r.quality, source: 'bili', cached: false, via: 'locked', locked: true };
      } catch (err) {
        if (lockAc.signal.aborted || err instanceof PlaybackAborted || (err as { name?: string })?.name === 'AbortError') {
          throw new PlaybackAborted('TRACK_SWITCHED');
        }
        const reason = err instanceof Error ? err.message : String(err);
        noteLockFailure(db, ti, reason);
        publishEvent({
          id: `resolve-${ti}`,
          type: 'resolve.relock',
          title: '原 B 站链接已失效，已自动换源',
          subtitle: `${lock.bvid} · ${reason}`,
          tone: 'warning',
          ttl: 5000,
          payload: { ti, bvid: lock.bvid, reason },
        });
        // 锁定失效：落回下方方案 B（用特殊标记返回 null 由外层继续）
        return { url: '', quality: '', source: '', cached: false, via: 'plan-b' };
      }
    })().finally(() => inflight.delete(lockKey));
    const lockFlight: Flight<StreamInfo> = { promise: lockPromise, ac: lockAc, waiters: 0 };
    inflight.set(lockKey, lockFlight);
    const lockedRes = await attachFlight(lockFlight, opts.signal);
    if (lockedRes.url) return lockedRes;
  }

  if (!force && rowFresh) {
    return { url: row!.stream_url as string, quality: row!.quality || '', source: row!.source || 'bili', cached: false, via: 'plan-b' };
  }
  if (!force && failureFresh(row) && row?.failed_reason) {
    throw new HttpError(501, row.failed_reason);
  }
  const key = `${ti}:${opts.skipBili ? 'fallback' : 'plan'}${force ? ':force' : ''}`;
  const running = inflight.get(key);
  if (running) return attachFlight(running, opts.signal);

  const sharedAc = new AbortController();
  const promise = (async (): Promise<StreamInfo> => {
    try {
      const planTrack = { ti, id: t.id, t: t.t, a: t.a, dur: t.dur, inst: t.inst, lang: t.lang };
      // 源亲和直连：如果历史上成功过（且规则版本达标，且非显式 ?refresh=1 强制重解析），直链过期时先按平台 ID 直取，跳过全网搜索
      if (!force && rowVersionOk && row?.source && (row.source_id || row.bvid) && (!opts.skipBili || row.source !== 'bili')) {
        const directHit = await resolveBySourceAffinity(
          { source: row.source, sourceId: row.source_id, bvid: row.bvid, cid: row.cid },
          planTrack,
          { skipBili: opts.skipBili, signal: sharedAc.signal }
        );
        if (directHit) {
          writeAudioCache(db, {
            ti,
            bvid: directHit.bvid,
            cid: directHit.cid,
            streamUrl: directHit.url,
            quality: directHit.quality,
            expiresAt: directHit.expiresAt,
            failedReason: null,
            source: directHit.source,
            sourceId: directHit.sourceId ?? null,
          });
          return { url: directHit.url, quality: directHit.quality, source: directHit.source, cached: false, via: 'plan-b' };
        }
      }

      // 只有非锁定曲目才把历史 bvid 当「优先解析线索」；锁定曲目上面已经处理过
      const r = await resolvePlanB(planTrack, {
        // 只有非锁定曲目才把历史 bvid 当「优先解析线索」；锁定曲目上面已经处理过。
        // 且线索本身也要过版本闸门：旧规则搜出来的 bvid 可能就是错版本（B 站 `[重混]` 之类），
        // 拿它当线索会绕过新规则直接复用 —— 规则升版后必须让它重新搜。
        boundBvid: force || opts.skipBili || lock?.bvid ? null : rowVersionOk ? (row?.bvid ?? null) : null,
        refresh: force,
        skipBili: opts.skipBili,
        signal: sharedAc.signal,
      });
      writeAudioCache(db, {
        ti,
        bvid: r.bvid,
        cid: r.cid,
        streamUrl: r.url,
        quality: r.quality,
        expiresAt: r.expiresAt,
        failedReason: null,
        source: r.source,
        sourceId: r.sourceId ?? null,
      });
      return { url: r.url, quality: r.quality, source: r.source, cached: false, via: 'plan-b' };
    } catch (err) {
      // 切歌中止（PlaybackAborted）不是解析失败：写进失败缓存会把这首歌钉死 6 小时
      // （failureFresh 短路成 501 TRACK_SWITCHED，用户切回来也起播不了）。如实回 499，不落库。
      if (err instanceof PlaybackAborted || (err as { name?: string })?.name === 'PlaybackAborted') {
        throw new HttpError(499, '播放已切歌，本次解析作废');
      }
      const reason = err instanceof Error ? err.message : String(err);
      // 备用档失败不要把全顺位档的可用缓存冲成失败态
      if (!opts.skipBili) writeAudioCache(db, { ti, failedReason: reason });
      reportResolveFailure(db);
      throw new HttpError(502, reason);
    }
  })().finally(() => inflight.delete(key));

  const flight: Flight<StreamInfo> = { promise, ac: sharedAc, waiters: 0 };
  inflight.set(key, flight);
  return attachFlight(flight, opts.signal);
}

/**
 * 队列预解析（Prefetch）：后台把下一首的音源搜好并缓存**流地址**，前端切歌时直接命中库缓存。
 * 单槽位抢占：快速切歌时自动掐掉上一条过期的预解析，绝不堆积后台 yt-dlp 抢占带宽。
 */
export function prefetchStream(db: Db, ti: number): void {
  if (!trackForAudio(db, ti)) return;
  const blob = cachedBlob(db, ti);
  if (blob && blob.resolverVersion >= RESOLVER_VERSION) return;
  if (blob) invalidateBlob(db, ti);
  const row = readAudioCache(db, ti);
  if (row?.stream_url && streamStillValid(row.expires_at) && Number(row.resolver_version || 0) >= RESOLVER_VERSION) return;
  if (activePrefetch?.ti === ti) return;
  cancelPrefetchIfOther(ti);
  const ac = new AbortController();
  activePrefetch = { ti, ac };
  void ensureStream(db, ti, false, { signal: ac.signal })
    .then((s) => console.log(`[data-service] 预解析完成 ti=${ti} via=${s.via} source=${s.source}`))
    .catch((err) => {
      if (ac.signal.aborted) return;
      console.log(`[data-service] 预解析失败 ti=${ti}: ${err instanceof Error ? err.message : String(err)}`);
    })
    .finally(() => {
      if (activePrefetch?.ac === ac) activePrefetch = null;
    });
}

/** 正式播放启动时抢占无关的后台预解析，避免 yt-dlp / 网络带宽竞争 */
export function preemptPrefetch(playingTi: number): void {
  cancelPrefetchIfOther(playingTi);
}

/** 播放被切歌打断：不要当成「解析失败」，把原因如实回给前端 */
export function rethrowPlaybackAbort(err: unknown): never {
  if (err instanceof PlaybackAborted || (err as { name?: string })?.name === 'PlaybackAborted') {
    throw new HttpError(499, '播放已切歌，本次解析作废');
  }
  throw err instanceof HttpError ? err : new HttpError(502, err instanceof Error ? err.message : String(err));
}
