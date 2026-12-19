/**
 * 国内免登录音源：酷我 / 咪咕（方案 B 里排在网易云之后、B 站之前的「国内直连」档）。
 *
 * 这两个平台不支持「无会员→VIP 曲完整播放」，但它们对**免费曲**给的是完整 mp3/m4a，
 * 而且是国内直连、零 VPN 流量。命中即用；任何异常（风控 403 / 空结果 / 试听片段）
 * 都返回 null，让方案 B 继续往下滑一格 —— 这里不弹错、不重试。
 */
import { directFetch } from './net.ts';
import { cleanTitle, matchScore, primaryArtist, querySafeArtist } from './match.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** 试听残片阈值：宽度 50s（规格书 2.3.2） */
const PREVIEW_MAX_SEC = 50;
/** 原曲超过这个长度才判定「<50s 一定是试听残片」 */
const STANDARD_MIN_SEC = 90;

export interface DomesticSource {
  url: string;
  quality: string;
  source: 'kuwo' | 'migu';
  /** 直链有效期（酷我 / 咪咕都短，按 30 分钟保守记） */
  expiresAt: string;
  sourceId?: string;
}

export interface TrackInput {
  ti?: number;
  t: string;
  a: string;
  dur: number;
  /** 目标本身是纯伴奏 → 只有伴奏候选可上位 */
  inst?: boolean;
}

function ttl(ms = 30 * 60 * 1000): string {
  return new Date(Date.now() + ms).toISOString();
}

function query(t: TrackInput): string {
  const title = cleanTitle(t.t);
  const artist = querySafeArtist(primaryArtist(t.a));
  return `${title} ${artist}`.trim() || title;
}

/* ------------------------------ 酷我 ------------------------------ */

const KUWO_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** 酷我要求带 kw_token + csrf 头，token 从首页 Set-Cookie 里拿（单飞去重 + 缓存 10 分钟 + 及时 cancel 响应体） */
let kuwoToken: { token: string; at: number } = { token: '', at: 0 };
let kuwoTokenInflight: Promise<string> | null = null;

async function kuwoCsrf(signal?: AbortSignal): Promise<string> {
  if (kuwoToken.token && Date.now() - kuwoToken.at < 10 * 60 * 1000) return kuwoToken.token;
  if (!kuwoTokenInflight) {
    kuwoTokenInflight = (async () => {
      const res = await directFetch('https://www.kuwo.cn/', {
        headers: { 'user-agent': KUWO_UA },
        timeoutMs: 4_500,
      });
      const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      for (const line of raw) {
        const m = /kw_token=([^;]+)/i.exec(line);
        if (m) {
          kuwoToken = { token: m[1], at: Date.now() };
          return m[1];
        }
      }
      return '';
    })().finally(() => {
      kuwoTokenInflight = null;
    });
  }
  if (signal?.aborted) return '';
  return await kuwoTokenInflight;
}

/** 1B Range 探活 + 30 秒试听体积拦截（酷我/咪咕共用，避免 VIP 30s 试听切片混入播放） */
async function probeNotPreview(url: string, referer: string, standardDur: number, signal?: AbortSignal): Promise<boolean> {
  try {
    if (signal?.aborted) return false;
    const res = await directFetch(url, {
      method: 'GET',
      headers: { referer, range: 'bytes=0-0' },
      timeoutMs: 3_000,
      signal,
    });
    const ok = res.status === 206 || res.status === 200;
    const ct = res.headers.get('content-type') || '';
    const cr = res.headers.get('content-range') || '';
    const total = Number((/\/(\d+)$/.exec(cr) || [])[1] || 0) || Number(res.headers.get('content-length') || 0);
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    if (!ok || /text\/html/i.test(ct)) return false;
    // 标准曲 > 90s 但实际音频流 < 1.0MB（~30s 试听）直接拒收
    if (standardDur > STANDARD_MIN_SEC && total > 0 && total < 1_000_000) return false;
    return true;
  } catch {
    return false;
  }
}

/** 已知酷我 mid 直接取流（跳过搜索） */
export async function resolveKuwoById(mid: string, signal?: AbortSignal): Promise<DomesticSource | null> {
  try {
    if (!mid || signal?.aborted) return null;
    const csrf = await kuwoCsrf(signal);
    if (!csrf) return null;
    const purl = `https://www.kuwo.cn/api/v1/www/music/playUrl?mid=${encodeURIComponent(mid)}&type=music&httpsStatus=1&reqId=${Date.now()}`;
    const r2 = await directFetch(purl, {
      headers: { 'user-agent': KUWO_UA, referer: 'https://www.kuwo.cn/', csrf, cookie: `kw_token=${csrf}` },
      timeoutMs: 4_500,
      signal,
    });
    if (!r2.ok) return null;
    const j2 = (await r2.json()) as any;
    const url = String(j2?.data?.url || '');
    if (!/^https?:\/\//.test(url)) return null;
    return {
      url,
      quality: String(j2?.data?.bitrate ? `${Math.round(Number(j2.data.bitrate) / 1000)}K` : '标准'),
      source: 'kuwo',
      expiresAt: ttl(),
      sourceId: mid,
    };
  } catch {
    return null;
  }
}

export async function sourceKuwo(t: TrackInput, signal?: AbortSignal): Promise<DomesticSource | null> {
  try {
    if (signal?.aborted) return null;
    const csrf = await kuwoCsrf(signal);
    if (!csrf) return null;
    const u = `https://www.kuwo.cn/api/www/search/searchMusicBykeyWord?key=${encodeURIComponent(query(t))}&pn=1&rn=10&httpsStatus=1&reqId=${Date.now()}`;
    const res = await directFetch(u, {
      headers: {
        'user-agent': KUWO_UA,
        referer: 'https://www.kuwo.cn/search/list',
        csrf,
        cookie: `kw_token=${csrf}`,
        accept: 'application/json, text/plain, */*',
      },
      timeoutMs: 4_500,
      signal,
    });
    if (!res.ok) return null;
    const j = (await res.json()) as any;
    const list: any[] = j?.data?.list;
    if (!Array.isArray(list) || !list.length) return null;
    const ranked = list
      .map((s) => ({
        s,
        score: matchScore(t.t, t.a, t.dur, String(s?.name || ''), String(s?.artist || ''), Number(s?.duration || 0), undefined, { instrumental: t.inst === true, tightDur: true }),
      }))
      .filter((x) => x.score >= 5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    const mids = ranked
      .filter(({ s }) => {
        const dur = Number(s?.duration || 0);
        return !(dur && t.dur > STANDARD_MIN_SEC && dur < PREVIEW_MAX_SEC);
      })
      .map(({ s }) => String(s?.rid || s?.musicrid || '').replace(/^MUSIC_/, ''))
      .filter(Boolean);
    if (!mids.length) return null;
    // 并发探测前 3 个候选，按分数优先挑第一条真正完整可播的直链
    const results = await Promise.allSettled(mids.map((mid) => resolveKuwoById(mid, signal)));
    for (const r of results) {
      if (signal?.aborted) return null;
      if (r.status !== 'fulfilled' || !r.value) continue;
      if (await probeNotPreview(r.value.url, 'https://www.kuwo.cn/', t.dur, signal)) return r.value;
    }
    return null;
  } catch {
    return null;
  }
}

/* ------------------------------ 咪咕 ------------------------------ */

/** 已知咪咕 copyrightId 直接取流（跳过搜索） */
export async function resolveMiguById(copyrightId: string, signal?: AbortSignal): Promise<DomesticSource | null> {
  try {
    if (!copyrightId || signal?.aborted) return null;
    const pu = `https://music.migu.cn/v3/api/music/audioPlayer/getPlayInfo?dataType=2&copyrightId=${encodeURIComponent(copyrightId)}&type=1`;
    const r2 = await directFetch(pu, {
      headers: { 'user-agent': UA, referer: 'https://music.migu.cn/' },
      timeoutMs: 4_500,
      signal,
    });
    if (!r2.ok) return null;
    const j2 = (await r2.json()) as any;
    const url = String(j2?.data?.playUrl || j2?.data?.url || '');
    if (!/^https?:\/\//.test(url)) return null;
    return {
      url,
      quality: j2?.data?.formatId ? `${j2.data.formatId}` : '标准',
      source: 'migu',
      expiresAt: ttl(),
      sourceId: copyrightId,
    };
  } catch {
    return null;
  }
}

export async function sourceMigu(t: TrackInput, signal?: AbortSignal): Promise<DomesticSource | null> {
  try {
    if (signal?.aborted) return null;
    const q = query(t);
    const su = `https://m.music.migu.cn/migu/remoting/scr_search_tag?keyword=${encodeURIComponent(q)}&type=2&rows=10&pgc=1`;
    const res = await directFetch(su, { headers: { 'user-agent': UA, referer: 'https://m.music.migu.cn/' }, timeoutMs: 4_500, signal });
    if (!res.ok) return null;
    const j = (await res.json()) as any;
    const list: any[] = j?.musics || [];
    if (!Array.isArray(list) || !list.length) return null;
    const ranked = list
      .map((s) => ({
        s,
        score: matchScore(t.t, t.a, t.dur, String(s?.songName || s?.title || ''), String(s?.singerName || ''), 0, undefined, { instrumental: t.inst === true }),
      }))
      // 咪咕搜索无时长（dur=0），仅凭包含不校验时长极易撞错歌；收紧到 >=6（须精确曲名或带艺人校验强命中）
      .filter((x) => x.score >= 6)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    const cids = ranked.map(({ s }) => String(s?.copyrightId || s?.id || '')).filter(Boolean);
    if (!cids.length) return null;
    const results = await Promise.allSettled(cids.map((cid) => resolveMiguById(cid, signal)));
    for (const r of results) {
      if (signal?.aborted) return null;
      if (r.status !== 'fulfilled' || !r.value) continue;
      if (await probeNotPreview(r.value.url, 'https://music.migu.cn/', t.dur, signal)) return r.value;
    }
    return null;
  } catch {
    return null;
  }
}
