/**
 * 方案 B 多语种音源路由引擎（规格书第二节定稿）。
 *
 * 语种 → 顺位：
 *   zh（简中 / 粤语）：本地缓存 → 网易云（登录态，拦截 <50s 试听）→ 酷我 → 咪咕 → B 站 → YouTube Music
 *   en / jk（英文 / 日韩）：本地缓存 → 网易云 → YouTube Music（Songs 音轨）→ B 站
 *
 * 三条硬规则在这里落地：
 *   1) 30 秒试听硬拦截：流时长 <50s 而标准时长 >90s → 判为 VIP 试听残片，丢弃滑下一档；
 *   2) 时长窗 / 负面词过滤：交给 match.ts 的 scoreCandidate（>12s 降权、>30s 剔除、伴奏/教学硬剔除）；
 *   3) 关键词两级清洗 + 繁简归一：match.ts 的 buildQueryLadder / tradToSimp。
 *
 * 每次换档都往 SSE 推 `resolve.attempt`。**第 1 档与第 2 档起用同一句文案**
 * 「解析音源中(2/6)」——不再区分「解析音源中」与「尝试备用源」，避免同一件事两套说法；
 * 前端左下角队列与侧栏进度胶囊都读这一句（规格书 6.2 第 1 条的反馈位）。
 */
import type { Db } from './db.ts';
import { directFetch, getProxyEndpoint } from './net.ts';
import { cleanTitle, primaryArtist, querySafeArtist, scoreCandidate, tradToSimp, toHalfWidth } from './match.ts';
import { resolveQQByMid, sourceBili, sourceQQ } from './audio-source.ts';
import { resolveByBvid, resolveByBvidCid } from './bili.ts';
import { resolveKuwoById, resolveMiguById, sourceKuwo, sourceMigu, type DomesticSource } from './domestic.ts';
import { resolveYtMusicById, sourceYouTubeMusic } from './ytmusic.ts';
import { neteaseCookie, noteNeteaseRejected } from './netease-auth.ts';
import { noteResolveFailure, noteResolveSuccess } from './mihomo.ts';
import { publishEvent } from './events.ts';
import { PlaybackAborted } from './playjob.ts';
import { allowUpstream, noteUpstreamFailure, noteUpstreamSuccess } from './upstream-health.ts';

/* ------------------------------ 语种判定 ------------------------------ */

export type RouteLang = 'zh' | 'en' | 'jk';

// 仅匹配假名字母，排除中点 `・` (U+30FB) 与叠字符装饰，避免把含 `・` 的中文/英文标题误判为日韩
const KANA = /[\u3041-\u3096\u30a1-\u30fa]/;
const HANGUL = /[\uac00-\ud7af\u1100-\u11ff]/;
const HAN = /[\u4e00-\u9fff]/;
const LATIN = /[A-Za-z]/;

/**
 * 零成本分类（优先采信库内已校准的 tracks.language，否则按字符集分类）：
 *   日韩：ja / ko 或含假名/谚文
 *   英文：en 或不含中日韩字符且含拉丁字母
 *   简中/粤语：zh 或含汉字且不属于日韩
 */
export function classifyRouteLanguage(title: string, artist = '', storedLang = ''): RouteLang {
  const sl = (storedLang || '').trim().toLowerCase();
  if (sl === 'ja' || sl === 'ko') return 'jk';
  if (sl === 'en') return 'en';
  if (sl === 'zh') return 'zh';
  const pick = (s: string): RouteLang | null => {
    const v = s || '';
    if (!v) return null;
    if (KANA.test(v) || HANGUL.test(v)) return 'jk';
    if (HAN.test(v)) return 'zh';
    if (LATIN.test(v)) return 'en';
    return null;
  };
  // 优先判定曲名，次选主歌手名（规格书 2.1）
  return pick(title) ?? pick(artist) ?? 'zh';
}

/* ------------------------------ 顺位表 ------------------------------ */

export type Rung = 'cache' | 'netease' | 'qq' | 'kuwo' | 'migu' | 'bili' | 'ytmusic';

/**
 * 顺位表（用户口径 2026-12-12：**网易云拿不到可播直链就立刻换 QQ 搜一次**）。
 *
 * 网易云大量日韩 / 欧美曲目是「有曲目、无免费版权」——搜索能命中、试听直链 302 到 /404。
 * 这种情况以前直接跳到 YouTube Music / B 站，等于把「QQ 有免费版权」的那批白白浪费掉；
 * 现在 netease 之后紧跟一档 qq，两边都拿不到才继续往下。
 */
export const LADDER: Record<RouteLang, Rung[]> = {
  zh: ['cache', 'netease', 'qq', 'kuwo', 'migu', 'bili', 'ytmusic'],
  en: ['cache', 'netease', 'qq', 'ytmusic', 'bili'],
  jk: ['cache', 'netease', 'qq', 'ytmusic', 'bili'],
};

export const RUNG_LABEL: Record<Rung, string> = {
  cache: '本地缓存',
  netease: '网易云',
  qq: 'QQ音乐',
  kuwo: '酷我',
  migu: '咪咕',
  bili: 'B站',
  ytmusic: 'YouTube Music',
};

export function planFor(lang: RouteLang): Rung[] {
  return [...LADDER[lang]];
}

/* ------------------------------ 结果形状 ------------------------------ */

export interface PlanSource {
  url: string;
  quality: string;
  source: 'bili' | 'netease' | 'qq' | 'kuwo' | 'migu' | 'ytmusic';
  bvid: string | null;
  cid: number | null;
  expiresAt: string;
  /** 命中的顺位（给前端展示「音源来源」用） */
  rung: Rung;
  /** 平台曲目 ID（用于直链过期后直接按 ID 重取，跳过全网搜索） */
  sourceId?: string | null;
}

export interface PlanTrack {
  ti: number;
  id?: string;
  t: string;
  a: string;
  dur: number;
  /** 目标曲目是纯伴奏（tracks.is_instrumental）：寻源只认伴奏版本 */
  inst?: boolean;
  /** 库里已判定的语种（zh/en/ja/ko/instrumental/other） */
  lang?: string;
}

export interface PlanAttempt {
  ti: number;
  rung: Rung;
  label: string;
  /** 第几次尝试（1 起） */
  index: number;
  total: number;
  lang: RouteLang;
  ok?: boolean;
  reason?: string;
}

export interface PlanOptions {
  /** 用户手动绑定的 bvid：优先按它解析（失败继续走顺位，不判死） */
  boundBvid?: string | null;
  /** 强制刷新（过期重解析），会跳过 in-memory 猜测 */
  refresh?: boolean;
  /** 前端第 2 次自愈重试：跳过 B 站这一档 */
  skipBili?: boolean;
  /** 本首播放任务的信号：切歌后立刻停止后续顺位（规格书 v2 第四节） */
  signal?: AbortSignal;
  onAttempt?: (a: PlanAttempt) => void;
}

/* ------------------------------ 网易云 ------------------------------ */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const NETEASE_TTL_MS = 100 * 60 * 1000;

interface NeteaseCandidate {
  id: string;
  name: string;
  artists: string;
  duration: number;
  fee?: number;
  /** 平台别名（`alia`）：伴奏 / 伴奏版 / 翻奏版的印记经常只写在这里 */
  alias?: string;
}

async function neteaseSearch(t: PlanTrack, signal?: AbortSignal): Promise<NeteaseCandidate[]> {
  if (!allowUpstream('netease').ok) return [];
  const cookie = neteaseCookie();
  const q1 = `${cleanTitle(t.t)} ${querySafeArtist(primaryArtist(t.a))}`.trim() || cleanTitle(t.t);
  const q2 = tradToSimp(toHalfWidth(cleanTitle(t.t))).trim();
  const queries = q2 && q2 !== q1 ? [q1, q2] : [q1];

  const parseSongs = (songs: any[]): NeteaseCandidate[] =>
    songs.map((s: any) => ({
      id: String(s?.id ?? ''),
      name: String(s?.name ?? ''),
      artists: Array.isArray(s?.artists ?? s?.ar)
        ? (s.artists ?? s.ar).map((a: any) => String(a?.name ?? '')).join(' / ')
        : '',
      duration: Math.round(Number(s?.duration ?? s?.dt ?? 0) / 1000),
      fee: Number(s?.fee ?? -1),
      alias: [
        Array.isArray(s?.alias ?? s?.alia) ? (s.alias ?? s.alia).join(' ') : '',
        Array.isArray(s?.tns) ? s.tns.join(' ') : '',
      ]
        .filter(Boolean)
        .join(' '),
    }));

  for (const q of queries) {
    if (signal?.aborted) return [];
    // 优先 /api/cloudsearch/pc（较不易触发 405），失败再退回 /api/search/get/web
    const attempts: Array<() => Promise<Response>> = [
      () =>
        directFetch('https://music.163.com/api/cloudsearch/pc', {
          method: 'POST',
          headers: {
            referer: 'https://music.163.com/',
            'content-type': 'application/x-www-form-urlencoded',
            ...(cookie ? { cookie } : {}),
          },
          body: new URLSearchParams({ s: q, type: '1', offset: '0', limit: '10' }).toString(),
          timeoutMs: 4_500,
          signal,
        }),
      () =>
        directFetch(
          `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(q)}&type=1&offset=0&limit=10&sub=false`,
          {
            headers: { referer: 'https://music.163.com/', ...(cookie ? { cookie } : {}) },
            timeoutMs: 4_500,
            signal,
          }
        ),
    ];
    for (const run of attempts) {
      if (signal?.aborted) return [];
      try {
        const res = await run();
        if (res.status === 301 || res.status === 403) {
          if (cookie) noteNeteaseRejected(`搜索返回 HTTP ${res.status}`);
          continue;
        }
        if (!res.ok) continue;
        const j = (await res.json()) as any;
        const code = Number(j?.code ?? 200);
        if (code === -352 || code === 405) {
          if (cookie && code === -352) noteNeteaseRejected('搜索被风控 -352');
          noteUpstreamFailure('netease', `code ${code}`, { immediate: code === 405 });
          continue;
        }
        noteUpstreamSuccess('netease');
        const songs: any[] = j?.result?.songs;
        if (Array.isArray(songs) && songs.length) return parseSongs(songs);
        break; // 正常 200 但 0 结果，换下一条查询词
      } catch {
        continue;
      }
    }
  }
  return [];
}

/** 免费曲的 302 直链；VIP / 无版权会 302 到 /404（content-type 变 text/html） */
async function neteaseStreamUrl(id: string, signal?: AbortSignal): Promise<{ url: string; bytes: number; type: string } | null> {
  const cookie = neteaseCookie();
  try {
    if (signal?.aborted) return null;
    const res = await directFetch(`https://music.163.com/song/media/outer/url?id=${encodeURIComponent(id)}.mp3`, {
      method: 'GET',
      headers: { referer: 'https://music.163.com/', range: 'bytes=0-0', ...(cookie ? { cookie } : {}) },
      timeoutMs: 3_500,
      signal,
    });
    const type = res.headers.get('content-type') || '';
    if (!/audio\//i.test(type)) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      return null;
    }
    const cr = res.headers.get('content-range') || '';
    const total = Number((/\/(\d+)$/.exec(cr) || [])[1] || 0);
    const bytes = total || Number(res.headers.get('content-length') || 0);
    // 只用它探长度，不消费音频体
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return { url: res.url, bytes, type };
  } catch {
    return null;
  }
}

/**
 * 「纯音乐 / 器乐」权威判定（语言无关）：网易云歌词接口对纯器乐条目直接给 `pureMusic: true`
 * （实测：八音盒版 / CD 伴奏版 = true，原唱 = 字段缺失）。
 *
 * 这是负面词黑名单之外的第二道地基：器乐版不论用哪种语言命名（オルゴール / 오르골 /
 * 8bit / 无名翻奏社 / 干脆就叫原名），只要平台标了纯音乐，就不该顶替有歌词的原唱。
 * 拿不到响应 / code≠200 / 不确定 → 一律按「不是纯音乐」放行，绝不因为查不到而判死。
 */
export function pureMusicOf(j: unknown): boolean {
  const v = j as { code?: number; pureMusic?: boolean } | null;
  if (!v || Number(v.code) !== 200) return false;
  return v.pureMusic === true;
}

async function neteasePureMusic(id: string, signal?: AbortSignal): Promise<boolean> {
  try {
    if (signal?.aborted) return false;
    const cookie = neteaseCookie();
    const res = await directFetch(`https://music.163.com/api/song/lyric?id=${encodeURIComponent(id)}&lv=1&kv=1&tv=-1`, {
      headers: { referer: 'https://music.163.com/', ...(cookie ? { cookie } : {}) },
      timeoutMs: 3_500,
      signal,
    });
    if (!res.ok) return false;
    return pureMusicOf(await res.json());
  } catch {
    return false;
  }
}

/**
 * 30 秒试听硬拦截（规格书 2.3.2，纯函数、可离线断言）：
 * 流时长 <50s 且标准时长 >90s → 判为 VIP 试听残片，必须丢弃。
 */
export const PREVIEW_MAX_SEC = 50;
export const STANDARD_MIN_SEC = 90;
export function isPreviewFragment(streamSeconds: number, standardSeconds: number): boolean {
  return streamSeconds > 0 && streamSeconds < PREVIEW_MAX_SEC && standardSeconds > STANDARD_MIN_SEC;
}

/**
 * 30 秒试听硬拦截：靠字节数反推时长。
 * 默认按 200K（25 KB/s）估算：
 *   · 30 秒试听即便 320K 也仅 ~1.2MB → 48s (<50s 稳定拦截)；
 *   · 真实免费 128K 完整曲（>=90s, >=1.44MB）→ >=58s（不再误杀 91s–124s 的合法免费 128K 歌曲）。
 */
export function estimateSeconds(bytes: number, qualityHint = 200): number {
  if (!bytes) return 0;
  const kbps = qualityHint >= 256 ? 320 : qualityHint <= 144 ? 128 : 200;
  return Math.round(bytes / ((kbps * 1000) / 8));
}

/** 已知网易云歌曲 ID 直接取流（跳过搜索） */
export async function resolveNeteaseById(
  id: string,
  dur: number,
  inst?: boolean,
  signal?: AbortSignal
): Promise<PlanSource | null> {
  if (!id || signal?.aborted) return null;
  const got = await neteaseStreamUrl(id, signal);
  if (!got) return null;
  const secs = estimateSeconds(got.bytes);
  if (isPreviewFragment(secs, dur)) return null;
  if (inst !== true && (await neteasePureMusic(id, signal))) return null;
  return {
    url: got.url,
    quality: '标准',
    source: 'netease',
    bvid: null,
    cid: null,
    expiresAt: new Date(Date.now() + NETEASE_TTL_MS).toISOString(),
    rung: 'netease',
    sourceId: id,
  };
}

export async function sourceNeteasePlan(t: PlanTrack, signal?: AbortSignal): Promise<PlanSource | null> {
  const list = await neteaseSearch(t, signal);
  if (!list.length || signal?.aborted) return null;
  const hasCookie = Boolean(neteaseCookie());
  const freeWeight = (fee?: number): number => (fee === 0 || fee === 8 ? 1 : 0);
  const ranked = list
    .filter((c) => hasCookie || (c.fee !== 1 && c.fee !== 4))
    .map((c) => ({
      c,
      score:
        scoreCandidate(
          t.t,
          t.a,
          t.dur,
          { title: c.name, artist: c.artists, duration: c.duration, extra: c.alias || '' },
          { instrumental: t.inst === true, tightDur: true }
        ) ?? 0,
    }))
    .filter((x) => x.score >= 5)
    .sort((a, b) => b.score - a.score || freeWeight(b.c.fee) - freeWeight(a.c.fee))
    .slice(0, 3);
  if (!ranked.length) return null;

  // 倒置顺序 + 并发探直链：只对真正拿到完整音频流的候选才查 pureMusic，省掉大量无效请求
  const probes = await Promise.allSettled(ranked.map((x) => neteaseStreamUrl(x.c.id, signal)));
  for (let i = 0; i < ranked.length; i++) {
    if (signal?.aborted) return null;
    const probe = probes[i];
    if (probe.status !== 'fulfilled' || !probe.value) continue;
    const secs = estimateSeconds(probe.value.bytes);
    if (isPreviewFragment(secs, t.dur)) continue;
    const { c } = ranked[i];
    if (t.inst !== true && (await neteasePureMusic(c.id, signal))) continue;
    return {
      url: probe.value.url,
      quality: '标准',
      source: 'netease',
      bvid: null,
      cid: null,
      expiresAt: new Date(Date.now() + NETEASE_TTL_MS).toISOString(),
      rung: 'netease',
      sourceId: c.id,
    };
  }
  return null;
}

/* ------------------------------ 单档执行 ------------------------------ */

async function runRung(
  rung: Rung,
  t: PlanTrack,
  boundBvid?: string | null,
  signal?: AbortSignal
): Promise<PlanSource | null> {
  if (signal?.aborted) return null;
  const ac = signal ?? new AbortController().signal;
  switch (rung) {
    case 'netease':
      return sourceNeteasePlan(t, ac);
    case 'qq': {
      // 网易云 404（无免费版权）后的第一档兜底：QQ 音乐搜一次（只收免费整曲，VIP 空 purl 直接跳过）
      const r = await sourceQQ(ac, { id: t.id || String(t.ti), t: t.t, a: t.a, dur: t.dur, inst: t.inst });
      return r
        ? { url: r.url, quality: r.quality, source: 'qq', bvid: null, cid: null, expiresAt: r.expiresAt, rung, sourceId: r.sourceId ?? null }
        : null;
    }
    case 'kuwo': {
      const d: DomesticSource | null = await sourceKuwo({ ...t, inst: t.inst }, ac);
      return d
        ? { url: d.url, quality: d.quality, source: d.source, bvid: null, cid: null, expiresAt: d.expiresAt, rung, sourceId: d.sourceId ?? null }
        : null;
    }
    case 'migu': {
      const d: DomesticSource | null = await sourceMigu({ ...t, inst: t.inst }, ac);
      return d
        ? { url: d.url, quality: d.quality, source: d.source, bvid: null, cid: null, expiresAt: d.expiresAt, rung, sourceId: d.sourceId ?? null }
        : null;
    }
    case 'bili': {
      // 用户手动绑定的 bvid 优先（解析失败就落回自动搜索，不把这首判死）
      if (boundBvid && /^BV[0-9A-Za-z]{10}$/.test(boundBvid)) {
        try {
          const r = await resolveByBvid(boundBvid, ac);
          return {
            url: r.streamUrl,
            quality: r.quality,
            source: 'bili',
            bvid: r.bvid,
            cid: r.cid,
            expiresAt: r.expiresAt,
            rung,
            sourceId: r.bvid,
          };
        } catch (err) {
          if (ac.aborted) throw err;
          /* 继续走搜索 */
        }
      }
      const r = await sourceBili(ac, {
        id: t.id || String(t.ti),
        t: t.t,
        a: t.a,
        dur: t.dur,
        inst: t.inst,
      });
      return r
        ? { url: r.url, quality: r.quality, source: 'bili', bvid: r.bvid, cid: r.cid, expiresAt: r.expiresAt, rung, sourceId: r.bvid }
        : null;
    }
    case 'ytmusic': {
      const r = await sourceYouTubeMusic(t, undefined, ac);
      return r
        ? { url: r.url, quality: r.quality, source: 'ytmusic', bvid: null, cid: null, expiresAt: r.expiresAt, rung, sourceId: r.videoId }
        : null;
    }
    default:
      return null;
  }
}

/** 源亲和直连：直链过期时凭上次记住的 source + source_id / bvid 直接取流，跳过全网搜索 */
export async function resolveBySourceAffinity(
  hint: { source: string; sourceId?: string | null; bvid?: string | null; cid?: number | null },
  track: PlanTrack,
  opts: { skipBili?: boolean; signal?: AbortSignal } = {}
): Promise<PlanSource | null> {
  if (opts.signal?.aborted) throw new PlaybackAborted('TRACK_SWITCHED');
  const signal = opts.signal ?? new AbortController().signal;
  try {
    switch (hint.source) {
      case 'bili':
      case 'bilibili-locked': {
        if (opts.skipBili) return null;
        const bvid = hint.bvid || hint.sourceId;
        if (!bvid || !/^BV[0-9A-Za-z]{10}$/.test(bvid)) return null;
        const r = await resolveByBvidCid(bvid, hint.cid ?? undefined, signal);
        return {
          url: r.streamUrl,
          quality: r.quality,
          source: 'bili',
          bvid: r.bvid,
          cid: r.cid,
          expiresAt: r.expiresAt,
          rung: 'bili',
          sourceId: r.bvid,
        };
      }
      case 'netease':
        return hint.sourceId ? await resolveNeteaseById(hint.sourceId, track.dur, track.inst, signal) : null;
      case 'qq': {
        if (!hint.sourceId) return null;
        const r = await resolveQQByMid(signal, hint.sourceId);
        return r
          ? { url: r.url, quality: r.quality, source: 'qq', bvid: null, cid: null, expiresAt: r.expiresAt, rung: 'qq', sourceId: r.sourceId ?? hint.sourceId }
          : null;
      }
      case 'kuwo': {
        if (!hint.sourceId) return null;
        const d = await resolveKuwoById(hint.sourceId, signal);
        return d
          ? { url: d.url, quality: d.quality, source: 'kuwo', bvid: null, cid: null, expiresAt: d.expiresAt, rung: 'kuwo', sourceId: d.sourceId ?? hint.sourceId }
          : null;
      }
      case 'migu': {
        if (!hint.sourceId) return null;
        const d = await resolveMiguById(hint.sourceId, signal);
        return d
          ? { url: d.url, quality: d.quality, source: 'migu', bvid: null, cid: null, expiresAt: d.expiresAt, rung: 'migu', sourceId: d.sourceId ?? hint.sourceId }
          : null;
      }
      case 'ytmusic': {
        if (!hint.sourceId) return null;
        if (!getProxyEndpoint() && !process.env.ECHOSODA_YTMUSIC_DIRECT) return null;
        const y = await resolveYtMusicById(hint.sourceId, signal, undefined, track.t);
        return y
          ? { url: y.url, quality: y.quality, source: 'ytmusic', bvid: null, cid: null, expiresAt: y.expiresAt, rung: 'ytmusic', sourceId: y.videoId }
          : null;
      }
      default:
        return null;
    }
  } catch (err) {
    if (opts.signal?.aborted || err instanceof PlaybackAborted || (err as { name?: string })?.name === 'AbortError') {
      throw new PlaybackAborted('TRACK_SWITCHED');
    }
    return null;
  }
}

/* ------------------------------ 编排（分级并发 + 优选窗口） ------------------------------ */

const inflight = new Map<number, Promise<PlanSource>>();
const PRIORITY_GRACE_MS = 700;

/**
 * 按方案 B 顺位解析一首曲目的完整音频流（分级并发对冲：Wave0 官方母带 0ms 起跑，
 * ytmusic / bili 错峰对冲，保留 700ms 优选窗口防止 B 站抢跑盖掉官方母带）。
 */
export async function resolvePlanB(track: PlanTrack, opts: PlanOptions = {}): Promise<PlanSource> {
  if (opts.signal?.aborted) throw new PlaybackAborted('TRACK_SWITCHED');
  const lang = classifyRouteLanguage(track.t, track.a, track.lang);
  const full = planFor(lang);
  const ladder = opts.skipBili ? full.filter((r) => r !== 'bili') : full;
  const reasons: string[] = [];
  const hasProxy = Boolean(getProxyEndpoint() || process.env.ECHOSODA_YTMUSIC_DIRECT);

  const activeRungs: Rung[] = [];
  for (const r of ladder) {
    if (r === 'cache') continue;
    if (r === 'ytmusic' && !hasProxy) {
      reasons.push(`${RUNG_LABEL[r]}: 未配置代理已跳过`);
      continue;
    }
    if ((r === 'netease' || r === 'qq') && !allowUpstream(r).ok) {
      reasons.push(`${RUNG_LABEL[r]}: 熔断冷却中已跳过`);
      continue;
    }
    activeRungs.push(r);
  }

  if (!activeRungs.length) {
    const detail = reasons.join('；') || '所有顺位都没有结果';
    publishEvent({
      id: `resolve-${track.ti}`,
      type: 'resolve.fail',
      title: '无可用音源',
      subtitle: detail,
      tone: 'error',
      ttl: 0,
      payload: { ti: track.ti, lang, attempts: ladder, detail },
    });
    throw new Error(detail);
  }

  const rankOf = new Map<Rung, number>();
  activeRungs.forEach((r, idx) => rankOf.set(r, idx));

  const pick = (names: Rung[]) => names.filter((r) => rankOf.has(r));
  const waves: Array<{ rungs: Rung[]; hedgeMs: number; onlyAfterPrevEmpty?: boolean }> =
    lang === 'zh'
      ? [
          { rungs: pick(['netease', 'qq']), hedgeMs: 0 },
          { rungs: pick(['kuwo', 'migu', 'bili']), hedgeMs: 250 },
          { rungs: pick(['ytmusic']), hedgeMs: 0, onlyAfterPrevEmpty: true },
        ].filter((w) => w.rungs.length > 0)
      : [
          { rungs: pick(['netease', 'qq']), hedgeMs: 0 },
          { rungs: pick(['ytmusic']), hedgeMs: 350 },
          { rungs: pick(['bili']), hedgeMs: 650 },
        ].filter((w) => w.rungs.length > 0);

  const raceAc = new AbortController();
  const total = activeRungs.length;

  return new Promise<PlanSource>((resolve, reject) => {
    let settled = false;
    let startedCount = 0;
    const startedRungs = new Set<Rung>();
    const finished = new Set<Rung>();
    const waveStarted = new Array<boolean>(waves.length).fill(false);
    const waveTimers: Array<ReturnType<typeof setTimeout>> = [];
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let best: { rank: number; hit: PlanSource } | null = null;

    const cleanup = () => {
      waveTimers.forEach((t) => clearTimeout(t));
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      opts.signal?.removeEventListener('abort', onParentAbort);
    };

    const succeed = (hit: PlanSource) => {
      if (settled) return;
      settled = true;
      cleanup();
      raceAc.abort();
      noteResolveSuccess();
      publishEvent({
        id: `resolve-${track.ti}`,
        type: 'resolve.done',
        title: '音源已就绪',
        subtitle: `${RUNG_LABEL[hit.rung]} · ${hit.quality}`,
        tone: 'success',
        ttl: 2200,
        payload: { ti: track.ti, rung: hit.rung, source: hit.source, quality: hit.quality },
      });
      resolve(hit);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      raceAc.abort();
      reject(err);
    };

    const onParentAbort = () => {
      fail(new PlaybackAborted('TRACK_SWITCHED'));
    };
    opts.signal?.addEventListener('abort', onParentAbort, { once: true });

    // 只等待「已经启动」且顺位更高的档位，避免 Wave 0 里的 bili 命中后白等 200ms 给永远不会启动的 ytmusic
    const higherNotDoneExists = (targetRank: number): boolean => {
      for (let i = 0; i < targetRank; i++) {
        const r = activeRungs[i];
        if (startedRungs.has(r) && !finished.has(r)) return true;
      }
      return false;
    };

    const tryCompleteOrLaunchNext = () => {
      if (settled) return;
      if (best && !higherNotDoneExists(best.rank)) {
        succeed(best.hit);
        return;
      }
      // 如果前面所有已启动的 wave 都空了，立刻触发下一个未启动的 wave（不等对冲计时器）
      for (let wi = 0; wi < waves.length; wi++) {
        if (waveStarted[wi]) continue;
        const prevAllDone = waves
          .slice(0, wi)
          .every((w) => w.rungs.every((r) => finished.has(r)));
        if (prevAllDone) {
          startWave(wi);
          return;
        }
        break;
      }
      if (finished.size >= total) {
        if (best) {
          succeed(best.hit);
          return;
        }
        const detail = reasons.length ? reasons.join('；') : '所有顺位都没有结果';
        publishEvent({
          id: `resolve-${track.ti}`,
          type: 'resolve.fail',
          title: '无可用音源',
          subtitle: detail,
          tone: 'error',
          ttl: 0,
          payload: { ti: track.ti, lang, attempts: ladder, detail },
        });
        fail(new Error(detail));
      }
    };

    const launchRung = (rung: Rung) => {
      if (settled || raceAc.signal.aborted) return;
      startedRungs.add(rung);
      const idx = ++startedCount;
      const attempt: PlanAttempt = {
        ti: track.ti,
        rung,
        label: RUNG_LABEL[rung],
        index: idx,
        total,
        lang,
      };
      opts.onAttempt?.(attempt);
      publishEvent({
        id: `resolve-${track.ti}`,
        type: 'resolve.attempt',
        title: '解析音源中…',
        subtitle: `解析音源中(${idx}/${total})`,
        tone: 'neutral',
        ttl: 0,
        payload: { ...attempt },
      });

      void runRung(rung, track, opts.boundBvid, raceAc.signal)
        .then((hit) => {
          finished.add(rung);
          if (settled) return;
          if (hit) {
            const rank = rankOf.get(rung) ?? 99;
            if (!best || rank < best.rank) best = { rank, hit };
            if (!higherNotDoneExists(best.rank)) {
              succeed(best.hit);
              return;
            }
            if (!graceTimer) {
              graceTimer = setTimeout(() => {
                graceTimer = null;
                if (best) succeed(best.hit);
              }, PRIORITY_GRACE_MS);
            }
            return;
          }
          reasons.push(`${RUNG_LABEL[rung]}: 无匹配`);
          tryCompleteOrLaunchNext();
        })
        .catch((err) => {
          finished.add(rung);
          if (settled) return;
          reasons.push(`${RUNG_LABEL[rung]}: ${err instanceof Error ? err.message : String(err)}`);
          tryCompleteOrLaunchNext();
        });
    };

    const startWave = (wi: number) => {
      if (settled || wi >= waves.length || waveStarted[wi]) return;
      waveStarted[wi] = true;
      for (const r of waves[wi].rungs) launchRung(r);
    };

    // 启动 Wave 0，并挂好后续波次的对冲定时器
    startWave(0);
    for (let wi = 1; wi < waves.length; wi++) {
      const w = waves[wi];
      if (!w.onlyAfterPrevEmpty && w.hedgeMs > 0) {
        const timer = setTimeout(() => {
          if (!best) startWave(wi);
        }, w.hedgeMs);
        waveTimers.push(timer);
      }
    }
  });
}

/** 同一首曲目的并发解析合并成一次（预解析 + 正式播放会同时进来） */
export function resolvePlanBDedup(track: PlanTrack, opts: PlanOptions = {}): Promise<PlanSource> {
  const key = track.ti;
  const running = inflight.get(key);
  if (running) return running;
  const job = resolvePlanB(track, opts).finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

/** 解析失败后记一次，连续两次会触发代理探测（规格书 5.3） */
export function reportResolveFailure(db: Db): void {
  noteResolveFailure(db);
}

/** 语种顺位自检用：给定标题返回顺位标签串 */
export function describePlan(title: string, artist = ''): string {
  const lang = classifyRouteLanguage(title, artist);
  return `${lang}: ${planFor(lang).map((r) => RUNG_LABEL[r]).join(' → ')}`;
}

export { UA as PLAN_UA };
