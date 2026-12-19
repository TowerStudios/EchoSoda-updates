/**
 * B 站匿名音源解析（本服务自实现，不引用任何外部项目代码）。
 *
 * 实测结论（2026-12-07 ~ 12-10，本机网络）：
 *   - /x/frontend/finger/spi           有 buvid3 / buvid4 → 匿名请求不被反爬直接挡掉
 *   - /x/web-interface/view?bvid=      返回 412（风控），不可靠
 *   - /x/player/pagelist?bvid=         200，能拿到 cid ✅（走这条）
 *   - /x/player/playurl?fnval=16       200，能拿到 DASH 音频流 ✅
 *   - 音频 CDN 必须带 Referer 且必须带 Range，否则 567 反爬页
 *   - /x/web-interface/search/type     200，能按关键词搜到 bvid ✅（给没有 bvid 的曲目兜底）
 *   - 搜索与 playurl 一律补 WBI 签名（w_rid + wts）后更稳，-352 概率明显下降（见 wbi.ts）
 */
import vm from 'node:vm';
import { anonCookie, qs, resetAntiBot, wbiSign } from './wbi.ts';
import { buildQueryLadder, cleanTitle, decodeEntities, primaryArtist, scoreCandidate } from './match.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

// platform-info / audio-source 仍从 bili 取这两个洗标题工具（历史入口，保持导出）
export { cleanTitle, decodeEntities };

/** resolveTrack 需要的最小曲目信息 */
export interface BiliTrackInput {
  id: string;
  t: string;
  a: string;
  dur: number;
}

/** 音源地址有效期（B 站 CDN 链接约 2 小时过期，这里取 2h − 300s 的余量，过期即重解析） */
const STREAM_TTL_MS = 2 * 60 * 60 * 1000 - 300 * 1000;

/* ------------------------------ 基础请求 ------------------------------ */

/** 匿名 buvid3 + buvid4 Cookie（实现在 wbi.ts，缓存 1 小时）；拿不到就无 Cookie 继续 */
async function anonymousCookie(force = false): Promise<string> {
  return anonCookie(force);
}

/** 登录态 Cookie 由 server 注入（存在自己的库里）；有它就带上去，能拿到更高码率 */
let cookieProvider: (() => string) | null = null;
export function setCookieProvider(fn: () => string): void {
  cookieProvider = fn;
}
function currentCookie(): string {
  try {
    return cookieProvider?.() || '';
  } catch {
    return '';
  }
}

/** 风控错误：调用方据此丢指纹重试一次，再失败才认栽 */
class AntiBotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AntiBotError';
  }
}

function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
}

/** 登录态 Cookie 缺 buvid3 时补并匿名指纹，保证高码率登录态同时具备风控基础字段 */
async function cookieWithBuvid(forceAnon = false): Promise<string> {
  const user = currentCookie().trim();
  if (!user) return anonymousCookie(forceAnon);
  if (/(?:^|;\s*)buvid3=/i.test(user)) return user;
  const anon = await anonymousCookie(forceAnon);
  return anon ? `${user}; ${anon}` : user;
}

/** 统一 GET：默认登录态+buvid3，公开搜索可走纯匿名态；-352 / 412 / v_voucher 抛 AntiBotError */
async function biliGet<T>(url: string, timeoutMs = 6_000, signal?: AbortSignal, preferAnon = false): Promise<T> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const cookie = preferAnon ? await anonymousCookie() : await cookieWithBuvid();
  const headers: Record<string, string> = { 'user-agent': UA, referer: REFERER };
  if (cookie) headers.cookie = cookie;
  const res = await fetch(url, { headers, signal: withTimeout(timeoutMs, signal) });
  if (res.status === 412 || res.status === 403) throw new AntiBotError(`bili HTTP ${res.status}`);
  if (!res.ok) throw new Error(`bili HTTP ${res.status}`);
  const json = (await res.json()) as T & { code?: number; data?: { v_voucher?: string } };
  const code = typeof json?.code === 'number' ? json.code : 0;
  // -352 = 风控校验失败，-412 = 请求被拦截
  if (code === -352 || code === -412 || code === -799) throw new AntiBotError(`bili code=${code}`);
  if (json?.data?.v_voucher) throw new AntiBotError('bili v_voucher');
  return json;
}

/** 带 WBI 签名的 GET：先签再取；命中风控就清指纹 + 重签，重试一次 */
async function biliGetSigned<T>(
  base: string,
  params: Record<string, string | number>,
  timeoutMs = 6_000,
  signal?: AbortSignal,
  preferAnon = false
): Promise<T> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const cookie = preferAnon ? await anonymousCookie() : await cookieWithBuvid();
  const url = `${base}?${qs(await wbiSign(params, cookie))}`;
  try {
    return await biliGet<T>(url, timeoutMs, signal, preferAnon);
  } catch (err) {
    if (signal?.aborted) throw err;
    if (!(err instanceof AntiBotError)) throw err;
    resetAntiBot();
    const fresh = preferAnon ? await anonymousCookie(true) : await cookieWithBuvid(true);
    const retryUrl = `${base}?${qs(await wbiSign(params, fresh))}`;
    return await biliGet<T>(retryUrl, timeoutMs, signal, preferAnon);
  }
}

/* ------------------------------ 解析链路 ------------------------------ */

export interface Resolved {
  bvid: string;
  cid: number;
  streamUrl: string;
  quality: string;
  expiresAt: string;
}

export function streamStillValid(expiresAt: string | null | undefined): boolean {
  if (!expiresAt) return false;
  const t = Date.parse(expiresAt);
  return Number.isFinite(t) && t > Date.now() + 60_000;
}

interface DashAudio {
  id?: number;
  baseUrl?: string;
  base_url?: string;
  backupUrl?: string[];
  backup_url?: string[];
  bandwidth?: number;
  codecs?: string;
}

interface PlayurlData {
  code: number;
  data?: {
    dash?: {
      duration?: number;
      audio?: DashAudio[];
      flac?: { audio?: DashAudio };
      dolby?: { audio?: DashAudio[] };
    };
  };
}

const QUALITY_LABEL: Record<number, string> = {
  30216: '64K',
  30232: '128K',
  30280: '192K',
  30250: 'Hi-Res',
  30251: 'Hi-Res',
  30259: '320K',
  30260: 'FLAC',
  30257: 'FLAC',
};

/** bvid → cid（pagelist 在匿名态比 view 稳） */
async function fetchCid(bvid: string, signal?: AbortSignal): Promise<number> {
  const json = await biliGet<{ code: number; data?: Array<{ cid: number }> }>(
    `https://api.bilibili.com/x/player/pagelist?bvid=${encodeURIComponent(bvid)}`,
    6_000,
    signal
  );
  const cid = json.code === 0 ? json.data?.[0]?.cid : undefined;
  if (!cid) throw new Error(`拿不到 cid（code=${json.code}）`);
  return cid;
}

/** bvid + cid → 最佳音频流 */
async function fetchStream(bvid: string, cid: number, signal?: AbortSignal): Promise<{ streamUrl: string; quality: string }> {
  const json = await biliGetSigned<PlayurlData>(
    'https://api.bilibili.com/x/player/playurl',
    { bvid, cid: String(cid), fnval: '16', fnver: '0', fourk: '1' },
    6_000,
    signal
  );
  if (json.code !== 0 || !json.data?.dash) throw new Error(`playurl 失败（code=${json.code}）`);
  const dash = json.data.dash;
  const list: Array<DashAudio & { tag?: string; priority?: number }> = (dash.audio || []).map((a) => ({
    ...a,
    // Chromium <audio> 对 AAC/FLAC 兼容性最好，Dolby EC-3/AC-3 容易解码失败，降到最后兜底
    priority: /ec-?3|ac-?3/i.test(String(a.codecs || '')) ? 0 : 2,
  }));
  if (dash.flac?.audio) list.unshift({ ...dash.flac.audio, tag: 'FLAC', priority: 3 });
  if (dash.dolby?.audio?.length) list.push({ ...dash.dolby.audio[0], tag: 'Dolby', priority: 0 });
  if (!list.length) throw new Error('没有可用音频流');
  list.sort((a, b) => (b.priority ?? 1) - (a.priority ?? 1) || (b.bandwidth || 0) - (a.bandwidth || 0));
  const seenUrl = new Set<string>();
  const candidates = list.flatMap((x) => {
    const urls = [x.baseUrl, x.base_url, ...(x.backupUrl || []), ...(x.backup_url || [])].filter(
      (u): u is string => typeof u === 'string' && u.length > 0 && !seenUrl.has(u) && Boolean(seenUrl.add(u))
    );
    return urls.map((u) => ({ url: u, quality: x.tag || QUALITY_LABEL[x.id || 0] || `${Math.round((x.bandwidth || 0) / 1000)}K` }));
  });
  // 每批 3 条 CDN 并发 1B Range 探测竞速，先回 206/200 的立即胜出并取消其余探测
  for (let i = 0; i < candidates.length; i += 3) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const batch = candidates.slice(i, i + 3);
    const hit = await raceReachable(batch, signal);
    if (hit) return { streamUrl: hit.url, quality: hit.quality };
  }
  throw new Error('音频流地址均不可达');
}

async function raceReachable(
  batch: Array<{ url: string; quality: string }>,
  signal?: AbortSignal
): Promise<{ url: string; quality: string } | null> {
  if (!batch.length) return null;
  const batchAc = new AbortController();
  const onParentAbort = () => batchAc.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });
  try {
    return await new Promise<{ url: string; quality: string } | null>((resolve) => {
      let left = batch.length;
      let settled = false;
      batch.forEach((c) => {
        void streamReachable(c.url, batchAc.signal).then((ok) => {
          if (settled) return;
          if (ok) {
            settled = true;
            batchAc.abort();
            resolve(c);
            return;
          }
          if (--left === 0) {
            settled = true;
            resolve(null);
          }
        });
      });
    });
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
  }
}

/** 1B Range 探测：上游 2.5 秒内回 206/200 才算可用 */
async function streamReachable(url: string, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': UA, referer: REFERER, range: 'bytes=0-0' },
      signal: withTimeout(2_500, signal),
    });
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    return res.status === 206 || res.status === 200;
  } catch {
    return false;
  }
}

/** 完整解析：bvid → cid → 音频直链 */
export async function resolveByBvid(bvid: string, signal?: AbortSignal): Promise<Resolved> {
  const cid = await fetchCid(bvid, signal);
  const { streamUrl, quality } = await fetchStream(bvid, cid, signal);
  return { bvid, cid, streamUrl, quality, expiresAt: new Date(Date.now() + STREAM_TTL_MS).toISOString() };
}

/** 已知 bvid + cid 时直接取流（对应原型的 /api/audio-proxy?bvid=&cid=） */
export async function resolveByBvidCid(bvid: string, cid?: number, signal?: AbortSignal): Promise<Resolved> {
  const realCid = cid && Number.isFinite(cid) && cid > 0 ? cid : await fetchCid(bvid, signal);
  const { streamUrl, quality } = await fetchStream(bvid, realCid, signal);
  return { bvid, cid: realCid, streamUrl, quality, expiresAt: new Date(Date.now() + STREAM_TTL_MS).toISOString() };
}

/* --------------------------- 视频信息 / 统计 --------------------------- */

export interface VideoStat {
  like: number;
  reply: number;
  view: number;
  favorite: number;
  coin: number;
  share: number;
}

export interface VideoInfo {
  bvid: string;
  cid: number;
  title: string;
  owner: string;
  duration: number;
  stat: VideoStat | null;
}

const ZERO_STAT: VideoStat = { like: 0, reply: 0, view: 0, favorite: 0, coin: 0, share: 0 };

function toStat(raw: Record<string, unknown> | undefined): VideoStat {
  if (!raw) return ZERO_STAT;
  const n = (v: unknown) => Number(v ?? 0) || 0;
  return {
    like: n(raw.like),
    reply: n(raw.reply),
    view: n(raw.view),
    favorite: n(raw.favorite),
    coin: n(raw.coin),
    share: n(raw.share),
  };
}

/**
 * 视频详情 + 真实统计（点赞 / 评论 / 播放 / 收藏 / 投币 / 分享）。
 *
 * 实测（2026-12-08，匿名态 + buvid3）：
 *   - /x/web-interface/view        → 412（风控）
 *   - /x/web-interface/wbi/view    → 200，**不需要 WBI 签名**，stat/title/owner 全有 ✅
 *   - /x/web-interface/archive/stat→ 404（老接口已下线）
 *   - /x/player/pagelist           → 200（只要 cid 时的兜底）
 */
export async function fetchVideoInfo(bvid: string): Promise<VideoInfo> {
  for (const base of ['https://api.bilibili.com/x/web-interface/wbi/view', 'https://api.bilibili.com/x/web-interface/view']) {
    try {
      const json = await biliGet<{
        code: number;
        data?: { cid?: number; title?: string; owner?: { name?: string }; duration?: number; stat?: Record<string, unknown> };
      }>(`${base}?bvid=${encodeURIComponent(bvid)}`);
      if (json.code === 0 && json.data?.cid) {
        return {
          bvid,
          cid: json.data.cid,
          title: json.data.title || '',
          owner: json.data.owner?.name || '',
          duration: json.data.duration || 0,
          stat: toStat(json.data.stat),
        };
      }
    } catch {
      /* 换下一个入口 */
    }
  }

  // 兜底：pagelist 拿 cid（统计拿不到不影响播放）
  const cid = await fetchCid(bvid);
  return { bvid, cid, title: '', owner: '', duration: 0, stat: null };
}

/** 公开搜索：给前端/调试用（对应原型 backend 的 POST /api/bilibili/search） */
/* SearchCandidate / searchVideos 定义在下面的「搜索兜底」一节（带 WBI 签名与 typeid） */

/* ------------------------------ 搜索兜底 ------------------------------ */

interface SearchItem {
  bvid?: string;
  title?: string;
  duration?: string;
  author?: string;
  typeid?: number | string;
  play?: number;
  like?: number;
}

/** "4:36" / "1:02:03" → 秒 */
function parseDur(s: string | undefined): number {
  if (!s) return 0;
  const parts = s.split(':').map((x) => Number(x));
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** 从 B 站搜索页 SSR HTML 提取 window.__pinia 中的视频条目（纯解析，供兜底与单测共用） */
export function parseBiliSsrHtml(html: string): SearchCandidate[] {
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let scriptBody = '';
  for (const m of String(html || '').matchAll(re)) {
    if (/window\.__pinia\s*=/.test(m[1])) {
      scriptBody = m[1];
      break;
    }
  }
  if (!scriptBody) return [];
  try {
    const sandbox: { window: { __pinia?: any } } = { window: {} };
    vm.runInNewContext(scriptBody, sandbox, { timeout: 800 });
    const sr = sandbox.window?.__pinia?.searchResponse;
    if (!sr || typeof sr !== 'object') return [];
    const buckets: unknown[] = [
      sr?.searchTypeResponse?.result,
      sr?.searchAllResponse?.result,
    ];
    const items: SearchItem[] = [];
    for (const bucket of buckets) {
      if (!Array.isArray(bucket)) continue;
      for (const entry of bucket) {
        if (!entry || typeof entry !== 'object') continue;
        const obj = entry as Record<string, unknown>;
        if (obj.result_type === 'video' && Array.isArray(obj.data)) {
          for (const v of obj.data) {
            if (v && typeof v === 'object') items.push(v as SearchItem);
          }
        } else if (typeof obj.bvid === 'string' && (!obj.type || obj.type === 'video' || obj.vtype === 'video')) {
          items.push(obj as SearchItem);
        }
      }
      if (items.length > 0) break;
    }
    const seen = new Set<string>();
    const out: SearchCandidate[] = [];
    for (const it of items) {
      if (!it.bvid || seen.has(it.bvid)) continue;
      seen.add(it.bvid);
      const rawDur = it.duration as unknown;
      const dur = typeof rawDur === 'number' ? rawDur : parseDur(typeof rawDur === 'string' ? rawDur : undefined);
      out.push({
        bvid: it.bvid,
        title: decodeEntities(it.title || '').replace(/<[^>]+>/g, ''),
        author: it.author || '',
        duration: dur,
        play: Number(it.play ?? 0) || 0,
        like: Number(it.like ?? 0) || 0,
        typeid: it.typeid === undefined ? undefined : Number(it.typeid),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** 搜索页 SSR 兜底（当 WBI/老搜索接口被 412 或 v_voucher 静默限流时接管） */
async function searchSsr(keyword: string, limit: number, signal?: AbortSignal): Promise<SearchCandidate[]> {
  const attempt = async (kw: string): Promise<SearchCandidate[]> => {
    if (!kw.trim()) return [];
    const cookie = await anonymousCookie();
    const headers: Record<string, string> = {
      'user-agent': UA,
      referer: 'https://search.bilibili.com/',
    };
    if (cookie) headers.cookie = cookie;
    const res = await fetch(`https://search.bilibili.com/video?keyword=${encodeURIComponent(kw)}`, {
      headers,
      signal: withTimeout(6_000, signal),
    });
    if (!res.ok) return [];
    const html = await res.text();
    return parseBiliSsrHtml(html).slice(0, limit);
  };
  const first = await attempt(keyword);
  if (first.length > 0) return first;
  if (/[()（）\[\]【】!！]/.test(keyword)) {
    const cleaned = keyword.replace(/[()（）\[\]【】]+/g, '').replace(/[!！]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (cleaned && cleaned !== keyword) return attempt(cleaned);
  }
  return [];
}

/**
 * 一次搜索（公开检索优先匿名 buvid3，避免登录态 SESSDATA 触发 v_voucher 软封控）：
 *   先 `/x/web-interface/wbi/search/type` → 再 `/x/web-interface/search/type` → 都受限则走搜索页 SSR 兜底。
 */
async function searchOnceRaw(keyword: string, limit: number, signal?: AbortSignal): Promise<SearchCandidate[]> {
  const params = { search_type: 'video', keyword, page: '1', page_size: String(Math.min(limit, 50)) };
  const entries = [
    'https://api.bilibili.com/x/web-interface/wbi/search/type',
    'https://api.bilibili.com/x/web-interface/search/type',
  ];
  let lastErr: unknown = null;
  for (const base of entries) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const json = await biliGetSigned<{ code: number; data?: { result?: SearchItem[]; v_voucher?: string; numResults?: number } }>(
        base,
        params,
        6_000,
        signal,
        true
      );
      const data = json.data;
      if (data?.v_voucher || (data && !Array.isArray(data.result) && data.numResults === undefined)) {
        throw new AntiBotError('bili v_voucher');
      }
      const items = data?.result || [];
      return items
        .filter((it) => Boolean(it.bvid))
        .map((it) => ({
          bvid: it.bvid as string,
          title: decodeEntities(it.title || '').replace(/<[^>]+>/g, ''),
          author: it.author || '',
          duration: parseDur(it.duration),
          play: Number(it.play ?? 0) || 0,
          like: Number(it.like ?? 0) || 0,
          typeid: it.typeid === undefined ? undefined : Number(it.typeid),
        }));
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
    }
  }
  try {
    const ssr = await searchSsr(keyword, limit, signal);
    if (ssr.length > 0) return ssr;
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  throw lastErr instanceof Error ? lastErr : new Error('B 站搜索失败');
}

/** 公开搜索：给前端/调试用（对应原型 backend 的 POST /api/bilibili/search） */
export interface SearchCandidate {
  bvid: string;
  title: string;
  author: string;
  duration: number;
  play: number;
  like: number;
  /** B 站分区 id（音乐区加权用） */
  typeid?: number;
}

export async function searchVideos(keyword: string, limit = 20): Promise<SearchCandidate[]> {
  const items = await searchOnceRaw(keyword, limit);
  return items.slice(0, limit);
}

export interface BestHit {
  bvid: string;
  score: number;
  play: number;
  /** 命中的那一级查询词（诊断用） */
  keyword: string;
}

/**
 * 阶梯搜索：按 L1 → L2 → L3 逐级下探，累计最优候选。
 *
 * 提前收手：某级返回「强命中」（>= 9 分，即曲名精确 + 时长 8s 内 + 艺人/分区加成）就停，
 * 不再发后续请求 —— 常规曲目只付一次搜索延迟；冷门曲 / 带括号副标题的日韩曲才会走满三级。
 */
export async function searchBest(
  track: { t: string; a: string; dur: number; inst?: boolean },
  maxQueries = 3,
  signal?: AbortSignal
): Promise<BestHit | null> {
  const queries = buildQueryLadder(track.t, track.a).slice(0, Math.max(1, maxQueries));
  let best: BestHit | null = null;
  for (const keyword of queries) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    let items: SearchCandidate[] = [];
    try {
      items = await searchOnceRaw(keyword, 20, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      continue; // 单级失败不影响下一级
    }
    for (const it of items) {
      const score = scoreCandidate(track.t, track.a, track.dur, it, { instrumental: track.inst === true });
      if (score === null || score < 5) continue;
      if (!best || score > best.score || (score === best.score && it.play > best.play)) {
        best = { bvid: it.bvid, score, play: it.play, keyword };
      }
    }
    if (best && best.score >= 9) break;
  }
  return best;
}

/** 给没有 bvid 的曲目按「曲名 + 艺人」搜一条最像的（统计/兜底用） */
export async function searchBvid(title: string, artist: string, durSec: number): Promise<string | null> {
  const hit = await searchBest({ t: title, a: artist, dur: durSec }).catch(() => null);
  return hit?.bvid ?? null;
}

/* --------------------------- 曲目级解析（带缓存） --------------------------- */

/** 曲目 → 播放地址：优先用库里的 bvid（id 形如 bili_BV…），否则阶梯搜索 */
export async function resolveTrack(track: BiliTrackInput): Promise<Resolved> {
  const bvidFromId = /^bili_(BV[0-9A-Za-z]+)$/.exec(track.id || '')?.[1];
  if (bvidFromId) return resolveByBvid(bvidFromId);
  const found = await searchBvid(track.t, track.a, track.dur);
  if (!found) throw new Error('B 站没有找到匹配的音源');
  return resolveByBvid(found);
}

/** 供诊断：这一首的阶梯查询词（/api/stream 的 debug 输出用） */
export function queryLadderOf(title: string, artist: string): string[] {
  return buildQueryLadder(title, artist);
}

export { primaryArtist };


