/**
 * 联网搜索：网易云音乐 + QQ 音乐的关键词搜索聚合。
 *
 * 设计原则（与本地 /api/search 对齐）：
 *   - 每个源独立超时、独立兜底：一个源挂了不影响另一个，也不影响本地曲库搜索。
 *   - 只做「搜索元数据」：标题 / 艺人 / 专辑 / 时长 / 封面。
 *   - 音源不从这里拿：联网命中的曲目入库后不带 bvid，播放时走既有 B 站解析管线
 *     （/api/audio/:ti → resolveTrack → 按「曲名 + 艺人 + 时长」搜 B 站）。
 *   - 网易云封面在搜索结果里不逐个请求（每个结果一次请求太重），入库时再按歌曲 id 解析。
 */
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { echoHue } from './repo.ts';
import { detectInstrumental } from './instrumental.ts';
import { neteaseCookie } from './netease-auth.ts';
import { buildMetaIndex, findMergeTarget } from './trackmerge.ts';
import { cleanMetaOf } from './clean.ts';
import { detectLanguage } from './langdet.ts';
import { allowUpstream, noteUpstreamFailure, noteUpstreamSuccess } from './upstream-health.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export interface OnlineHit {
  source: 'netease' | 'qq';
  /** 平台内歌曲 id（网易云数字 id；QQ songmid） */
  id: string;
  title: string;
  artist: string;
  album: string;
  /** 时长（秒） */
  duration: number;
  /** 封面原图地址；网易云在搜索结果阶段为空，入库时按歌曲 id 解析 */
  cover: string;
  /** 网易云专辑 id（元数据） */
  albumId?: string;
  /** QQ 专辑 mid（歌词/专辑信息解析用） */
  albumMid?: string;
  /** 规格书 v2：这版是纯伴奏（按平台印记判定） */
  inst?: boolean;
  /** 平台无版权 / 下架（如网易云 privilege.st < 0；注意 VIP 歌曲 st=0 不标此项） */
  noCopyright?: boolean;
  /** 本机已确认无可用音源（audio_cache failed_reason） */
  noAudio?: string;
}

export interface OnlineArtistMatch {
  id: string;
  name: string;
  pic: string;
  songCount: number;
  albumCount: number;
  source: 'netease' | 'qq';
}

export interface OnlineSearchResult {
  q: string;
  netease: OnlineHit[];
  qq: OnlineHit[];
  errors: Array<{ source: string; error: string }>;
  hasMore?: boolean;
  total?: number;
  artist?: OnlineArtistMatch | null;
  artistId?: string;
}

async function fetchJson(
  url: string,
  timeoutMs: number,
  headers: Record<string, string>,
  init?: { method?: string; body?: string }
): Promise<any> {
  const res = await fetch(url, {
    method: init?.method ?? 'GET',
    body: init?.body,
    headers: { 'user-agent': UA, ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as any;
}

/** 标题只做无害清理：压空白、去首尾空格；保留「(Live)」这类对曲目识别有用的后缀 */
function cleanTitle(s: string): string {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function names(list: unknown): string {
  if (!Array.isArray(list)) return '';
  return list
    .map((x: any) => (x && typeof x.name === 'string' ? x.name.trim() : ''))
    .filter(Boolean)
    .join(' / ');
}

export async function searchNeteasePaged(
  q: string,
  limit: number,
  offset = 0
): Promise<{ hits: OnlineHit[]; total: number; hasMore: boolean }> {
  const gate = allowUpstream('netease');
  if (!gate.ok) throw new Error(`网易云搜索熔断冷却中（剩余 ${Math.ceil(gate.waitMs / 1000)}s）：${gate.reason}`);
  const ck = neteaseCookie();
  const baseHeaders: Record<string, string> = {
    referer: 'https://music.163.com/',
    ...(ck ? { cookie: ck } : {}),
  };
  const safeOffset = Math.max(0, Math.floor(offset));

  let j: any = null;
  let lastErr: unknown = null;

  // 1) 主入口：POST /api/cloudsearch/pc（较 search/get/web 更不易触发 code 405 风控）
  try {
    const res = await fetchJson(
      'https://music.163.com/api/cloudsearch/pc',
      8000,
      { ...baseHeaders, 'content-type': 'application/x-www-form-urlencoded' },
      {
        method: 'POST',
        body: new URLSearchParams({ s: q, type: '1', offset: String(safeOffset), limit: String(limit) }).toString(),
      }
    );
    if (res && typeof res.code === 'number' && res.code !== 200 && !res.result) {
      lastErr = new Error(`网易云搜索被风控拦截（code ${res.code}），稍后再试`);
      if (res.code === 405 || res.code === -352) noteUpstreamFailure('netease', `code ${res.code}`);
    } else {
      j = res;
      noteUpstreamSuccess('netease');
    }
  } catch (err) {
    lastErr = err;
  }

  // 2) 回退：GET /api/search/get/web
  if (!j) {
    const url = `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(q)}&type=1&offset=${safeOffset}&limit=${limit}&sub=false`;
    try {
      const res = await fetchJson(url, 8000, baseHeaders);
      if (res && typeof res.code === 'number' && res.code !== 200 && !res.result) {
        const msg = `网易云搜索被风控拦截（code ${res.code}），稍后再试`;
        noteUpstreamFailure('netease', `code ${res.code}`, { immediate: res.code === 405 || res.code === -352 });
        throw new Error(msg);
      }
      j = res;
      noteUpstreamSuccess('netease');
    } catch (err) {
      const finalErr = lastErr instanceof Error && !/HTTP/.test(lastErr.message) ? lastErr : err;
      noteUpstreamFailure('netease', finalErr instanceof Error ? finalErr.message : String(finalErr));
      throw finalErr;
    }
  }

  const songs = j?.result?.songs;
  if (!Array.isArray(songs)) return { hits: [], total: 0, hasMore: false };
  const hits: OnlineHit[] = songs
    .filter(Boolean)
    .map((s: any) => {
      const artists = s.artists ?? s.ar;
      const album = s.album ?? s.al;
      const durMs = Number(s.duration ?? s.dt ?? 0);
      const alia = Array.isArray(s.alia) ? s.alia.map(String) : [];
      const tns = Array.isArray(s.tns) ? s.tns.map(String) : [];
      const privSt = s?.privilege?.st;
      return {
        source: 'netease' as const,
        id: String(s.id ?? ''),
        title: cleanTitle(s.name),
        artist: names(artists) || '未知艺人',
        album: String(album?.name || ''),
        duration: Math.max(0, Math.round(durMs / 1000)),
        cover: typeof album?.picUrl === 'string' ? album.picUrl : '',
        albumId: album?.id ? String(album.id) : undefined,
        // 网易云的伴奏印记：name + alia（别名）+ tns（译名）
        inst: detectInstrumental({
          title: cleanTitle(s.name),
          alias: [...alia, ...tns],
        }),
        ...(typeof privSt === 'number' && privSt < 0 ? { noCopyright: true } : {}),
      };
    })
    .filter((h: OnlineHit) => h.id && h.title);
  const total = Number(j?.result?.songCount || 0);
  const hasMore = total > 0 ? safeOffset + songs.length < total : hits.length >= limit;
  return { hits, total, hasMore };
}

export async function searchNetease(q: string, limit: number, offset = 0): Promise<OnlineHit[]> {
  return (await searchNeteasePaged(q, limit, offset)).hits;
}

export async function searchQQ(q: string, limit: number, page = 1): Promise<OnlineHit[]> {
  const gate = allowUpstream('qq');
  if (!gate.ok) throw new Error(`QQ 搜索熔断冷却中（剩余 ${Math.ceil(gate.waitMs / 1000)}s）：${gate.reason}`);
  const safePage = Math.max(1, Math.floor(page));
  // shc.y.qq.com 优先（c.y.qq.com 已常态 HTTP 500，放到最后兜底，每次搜索直接省去一次死 RTT）
  const hosts = ['https://shc.y.qq.com', 'https://c.y.qq.com'];
  const path = `/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(q)}&n=${limit}&format=json&p=${safePage}&t=0`;
  let j: any = null;
  let lastErr: unknown = null;
  for (const host of hosts) {
    try {
      j = await fetchJson(host + path, 8000, { referer: 'https://y.qq.com/' });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
    }
  }

  let clientErr: Error | null = null;
  if (j === null) {
    clientErr = new Error(`QQ 搜索接口不可达：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  } else if (j && j.subcode !== undefined && Number(j.subcode) !== 0 && /query error/i.test(String(j.message || ''))) {
    clientErr = new Error('QQ 搜索被限流（subcode -10003），过几分钟再试');
    noteUpstreamFailure('qq', 'subcode -10003', { immediate: true });
  } else {
    noteUpstreamSuccess('qq');
  }

  if (clientErr) {
    // 兜底：smartbox_new（在 client_search_cp 限流或挂掉时仍可拿到 songmid；仅第 1 页兜底，翻页不重复返回第 1 页）
    if (safePage <= 1) {
      try {
        const sb = await fetchJson(
          `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=${encodeURIComponent(q)}&format=json`,
          8000,
          { referer: 'https://y.qq.com/' }
        );
        const items = sb?.data?.song?.itemlist;
        if (Array.isArray(items) && items.length) {
          const hits: OnlineHit[] = items
            .slice(0, limit)
            .filter(Boolean)
            .map((s: any) => ({
              source: 'qq' as const,
              id: String(s.mid || s.id || ''),
              title: cleanTitle(s.name),
              artist: String(s.singer || '').trim() || '未知艺人',
              album: '',
              duration: 0,
              cover: '',
              inst: detectInstrumental({ title: cleanTitle(s.name) }),
            }))
            .filter((h: OnlineHit) => h.id && h.title);
          if (hits.length) return hits;
        }
      } catch {
        /* smartbox 也失败则抛回原始 client_search_cp 错误 */
      }
    }
    throw clientErr;
  }

  const list = j?.data?.song?.list;
  if (!Array.isArray(list)) return [];
  return list
    .filter(Boolean)
    .map((s: any) => {
      const albummid = String(s.albummid || '');
      return {
        source: 'qq' as const,
        id: String(s.songmid || s.songid || ''),
        title: cleanTitle(s.songname),
        artist: names(s.singer) || '未知艺人',
        album: String(s.albumname || ''),
        duration: Math.max(0, Number(s.interval || 0)),
        cover: albummid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albummid}.jpg?max_age=2592000` : '',
        albumMid: albummid || undefined,
        // QQ 的伴奏印记在副标题（subtitle）上
        inst: detectInstrumental({ title: cleanTitle(s.songname), subtitle: cleanTitle(s.subtitle || '') }),
      };
    })
    .filter((h: OnlineHit) => h.id && h.title);
}

export async function searchOnline(q: string, limit: number, offset = 0): Promise<OnlineSearchResult> {
  const safeOffset = Math.max(0, Math.floor(offset));
  const qqPage = Math.floor(safeOffset / Math.max(limit, 1)) + 1;
  const out: OnlineSearchResult = { q, netease: [], qq: [], errors: [], hasMore: false, total: 0 };
  let neMore = false;
  let neTotal = 0;
  const settled = await Promise.allSettled([
    searchNeteasePaged(q, limit, safeOffset).then((r) => {
      out.netease = r.hits;
      neMore = r.hasMore;
      neTotal = r.total;
    }),
    searchQQ(q, limit, qqPage).then((r) => {
      out.qq = r;
    }),
  ]);
  const labels = ['netease', 'qq'];
  settled.forEach((s, i) => {
    if (s.status === 'rejected') out.errors.push({ source: labels[i], error: s.reason instanceof Error ? s.reason.message : String(s.reason) });
  });
  out.total = neTotal;
  out.hasMore = neMore || out.qq.length >= limit;
  return out;
}

/** 网易云封面（入库时按歌曲 id 现取一张；失败返回空串，前端退回渐变占位）。
 *  album 详情接口会要登录（code -462），song/detail 不用登录且直接带 album.picUrl。 */
export async function neteaseSongCover(songId: string): Promise<string> {
  try {
    const j = await fetchJson(
      `https://music.163.com/api/song/detail/?id=${encodeURIComponent(songId)}&ids=%5B${encodeURIComponent(songId)}%5D`,
      8000,
      { referer: 'https://music.163.com/' }
    );
    const pic = j?.songs?.[0]?.album?.picUrl;
    return typeof pic === 'string' ? pic : '';
  } catch {
    return '';
  }
}

/** 把一条联网命中写进曲库（按「曲名 + 艺人」去重；已存在就复用 ti，不重复插）
 *
 * 命中口径分两层：
 *   ① 展示名完全相同 → 复用（原来的行为）；
 *   ② 展示名不同但清洗元数据（cleanTitle + 主艺人）命中本地那行 → 也复用，
 *      用户口径「本地有这首就优先用本地的音源和封面」（见 trackmerge.ts）。
 */
export async function importOnlineHit(db: Db, hit: OnlineHit): Promise<{ ti: number; existed: boolean }> {
  const title = (hit.title || '').trim();
  const artist = (hit.artist || '').trim();
  const keyT = title.toLowerCase();
  const keyA = artist.toLowerCase();
  const dup = db
    .prepare(`SELECT ti FROM tracks WHERE lower(title) = ? AND lower(artist) = ? ORDER BY (local_path IS NOT NULL AND local_path <> '') DESC, ti ASC LIMIT 1`)
    .get(keyT, keyA) as { ti: number } | undefined;
  if (dup) return { ti: dup.ti, existed: true };

  const merged = findMergeTarget(buildMetaIndex(db), title, artist, hit.duration, 'external-import');
  if (merged) return { ti: merged.ti, existed: true };

  let cover = hit.cover || '';
  if (!cover && hit.source === 'netease') cover = await neteaseSongCover(hit.id);
  const clean = cleanMetaOf(title, artist);
  const inst = Boolean(hit.inst);
  const lang = detectLanguage({ title, artist, instrumental: inst }).lang;
  const ti = tx(db, () => {
    const row = db.prepare(`SELECT COALESCE(MAX(ti), -1) + 1 AS next FROM tracks`).get() as { next: number };
    const nextTi = Number(row.next);
    db.prepare(
      `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, is_instrumental, clean_title, clean_artist, language, language_src, artist_src)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, 'auto', 'platform')`
    ).run(
      nextTi,
      `online_${hit.source}_${hit.id}`,
      title,
      artist,
      (hit.album || '').trim(),
      hit.duration || 200,
      cover,
      echoHue(title + artist),
      JSON.stringify(['online', hit.source]),
      inst ? 1 : 0,
      clean.cleanTitle,
      clean.cleanArtist,
      lang
    );
    return nextTi;
  });
  return { ti, existed: false };
}
