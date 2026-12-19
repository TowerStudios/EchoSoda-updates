/**
 * 平台元数据：封面 / 歌词 / 艺人 / 专辑，一律从主流音乐平台取（网易云优先、QQ 兜底），
 * 不用 B 站。结果按 key 缓存在本服务 meta 表（7 天），避免每次 bootstrap / 点开页面都打外网。
 *
 * 事实说明（实测，2026-12-09）：
 *   - 网易云 艺人详情 /api/artist/<id>、专辑搜索 type=10、歌词 /api/song/lyric 都无需登录；
 *     album 详情接口要登录（code -462），所以专辑信息走 type=10 搜索，不走详情。
 *   - 网易云免费接口不提供粉丝数（fansCount 需 weapi 加密），故粉丝一律不给假数，返回 0。
 *   - QQ 专辑详情 musicu.fcg（AlbumInfoServer/GetAlbumDetail）无需登录，有 publishDate + desc。
 *   - QQ 歌词 fcg_query_lyric_new（nobase64=1）无需登录。
 */
import { existsSync } from 'node:fs';
import type { Db } from './db.ts';
// 本地文件内嵌封面判定（本地优先：文件里有图就不要用在线图盖掉）
import { hasEmbeddedCover } from './embeddedcover.ts';
// 匹配口径统一在 match.ts（bili / audio-source / 平台元数据共用同一套）
import { cleanTitle, decodeEntities, matchScore, normArtist, normForMatch, primaryArtist, querySafeArtist, stripTrailingTranslationParen } from './match.ts';
import { type OnlineArtistMatch, type OnlineHit, neteaseSongCover, searchNetease, searchQQ } from './musicsearch.ts';
// 平台目录行的「本地曲库已有」标注：与联网入库同一套归一键（cleanTitle + 主艺人）
import { buildMetaIndex, metaKeyOf } from './trackmerge.ts';
import { readFailedAudioMap } from './repo.ts';
import { detectInstrumental } from './instrumental.ts';
import { neteaseCookie } from './netease-auth.ts';
import { readLyricCache, writeLyricCache } from './metacache.ts';
import { allowUpstream, runPool } from './upstream-health.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
/** 外语歌暂未拿到译文时缩短缓存有效期（15 分钟），避免上游抖动或限流把无译文结果锁死 7 天 */
const MONO_FOREIGN_LYRIC_TTL_MS = 15 * 60 * 1000;
/** 歌手/专辑目录「空曲目表」的短缓存：网易云 405 风控或 QQ 兜底时拿不到目录，别锁 7 天（10 分钟后重试） */
const EMPTY_CATALOG_TTL_MS = 10 * 60 * 1000;
/** QQ 兜底出来的目录只认 30 分钟：网易云恢复后要能换回网易云那份（来源更全：musicSize / hotSongs） */
const QQ_FALLBACK_TTL_MS = 30 * 60 * 1000;

/** 缓存里的目录还算不算「新鲜」：有曲目按正常 TTL；空目录 10 分钟；QQ 兜底 30 分钟 */
function catalogHitFresh(hitRaw: { at: number; v: { songs: { length: number }; source?: string } } | undefined): boolean {
  if (!hitRaw) return false;
  const age = Date.now() - hitRaw.at;
  if (hitRaw.v.songs.length > 0) return hitRaw.v.source !== 'qq' || age <= QQ_FALLBACK_TTL_MS;
  return age <= EMPTY_CATALOG_TTL_MS;
}

async function fetchJson(
  url: string,
  referer: string,
  timeoutMs = 10_000,
  extraHeaders?: Record<string, string>,
  init?: { method?: string; body?: string }
): Promise<any> {
  const res = await fetch(url, {
    method: init?.method ?? 'GET',
    body: init?.body,
    headers: { 'user-agent': UA, referer, ...extraHeaders },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as any;
}

/* ------------------------------ 缓存 ------------------------------ */

function cacheGetRaw<T>(db: Db, key: string): { at: number; v: T } | undefined {
  const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value?: string } | undefined;
  if (!row?.value) return undefined;
  try {
    const parsed = JSON.parse(row.value) as { at: number; v: T };
    if (!parsed || typeof parsed.at !== 'number') return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

function cacheGet<T>(db: Db, key: string, ttlMs = CACHE_TTL_MS): T | undefined {
  const parsed = cacheGetRaw<T>(db, key);
  if (!parsed || Date.now() - parsed.at > ttlMs) return undefined;
  return parsed.v;
}

function cachePut<T>(db: Db, key: string, v: T): void {
  db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
    key,
    JSON.stringify({ at: Date.now(), v })
  );
}

/* ------------------------------ 平台目录（歌手 / 专辑的真实曲目表） ------------------------------ */

/**
 * 平台目录曲目：与联网搜索命中（OnlineHit）同构，多一个「本地曲库已有」的 ti。
 *
 * 歌手页 / 专辑页收录的是**艺人 / 专辑本身在平台上的作品**（不是导入歌单里碰巧带到的那几首），
 * 本地曲库已有的标 ti（前端直接播本地行），没有的由前端点了再入库（POST /api/search/web/add）。
 */
export interface CatalogSong extends OnlineHit {
  /** 本地曲库已有这首 → 对应的 ti；无 = 纯在线曲目 */
  ti?: number;
}

/** 歌手页「专辑」网格的一张（网易云 hotAlbums） */
export interface ArtistAlbumItem {
  id: string;
  name: string;
  /** yyyy-mm-dd（平台没给就是空串） */
  date: string;
  cover: string;
  /** 专辑曲目数（平台 size） */
  size: number;
}

export interface ArtistInfo {
  name: string;
  pic: string;
  intro: string;
  fans: number;
  source: string;
  /** 平台侧艺人 id（网易云数字 id 或 QQ singerMid） */
  artistId?: string;
  /** 平台侧该艺人的歌曲总数（网易云 musicSize）；0 = 拿不到 */
  songCount: number;
  /** 平台侧该艺人的专辑总数（网易云 albumSize）；0 = 拿不到 */
  albumCount: number;
  /** 平台热门单曲（网易云 hotSongs，按平台热度，最多 50 首） */
  songs: CatalogSong[];
  /** 平台专辑（最新在前，最多 30 张） */
  albums: ArtistAlbumItem[];
}

function msToDate(ms: unknown): string {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return '';
  // 平台时间戳是毫秒；按本机时区取年月日（toISOString 是 UTC，会把北京时间 01-10 报成 01-09）
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function namesOf(list: unknown): string {
  if (!Array.isArray(list)) return '';
  return list
    .map((x: any) => (x && typeof x.name === 'string' ? x.name.trim() : ''))
    .filter(Boolean)
    .join(' / ');
}

/** 网易云歌曲对象 → CatalogSong（联网搜索 / artist hotSongs / album songs 三种形状共用） */
function neteaseSong(s: any): CatalogSong | null {
  const id = String(s?.id ?? '').trim();
  const title = String(s?.name ?? '').trim();
  if (!id || !title) return null;
  const artists = s?.artists ?? s?.ar;
  const album = s?.album ?? s?.al;
  const durMs = Number(s?.duration ?? s?.dt ?? 0);
  const alia = Array.isArray(s?.alia) ? s.alia.map(String) : [];
  const tns = Array.isArray(s?.tns) ? s.tns.map(String) : [];
  const privSt = s?.privilege?.st;
  return {
    source: 'netease',
    id,
    title,
    artist: namesOf(artists) || '未知艺人',
    album: String(album?.name || ''),
    albumId: album?.id ? String(album.id) : undefined,
    duration: Math.max(0, Math.round(durMs / 1000)),
    cover: typeof album?.picUrl === 'string' ? album.picUrl : '',
    inst: detectInstrumental({ title, alias: [...alia, ...tns] }),
    ...(typeof privSt === 'number' && privSt < 0 ? { noCopyright: true } : {}),
  };
}

/**
 * 给平台目录曲目标「本地曲库已有」的 ti（每次读缓存都重算，入库/删歌后立刻准）。
 * 口径：先「曲名 + 艺人」字面命中；再按 metaKey（cleanTitle + 主艺人）命中、优先带本地文件的、
 * 时长最接近的那行。时长差 > 10s 的视为不同版本（同名 live / 伴奏），不标。
 */
/**
 * 平台目录去重：网易云艺人 hotSongs 里同一首常挂两个条目
 * （专辑版 `A Rusty Dream (from Cyberpunk: Edgerunners 2)` + 原声带版 `A Rusty Dream`），
 * 不处理的话歌手页「热门单曲」会并排出现两行同一个歌（用户报「重复歌曲」）。
 * 口径：cleanTitle 归一（括号补充说明去掉）+ 主艺人相同，且时长差 ≤ 8s 才算同一首。
 */
function dedupeCatalogSongs(songs: CatalogSong[]): CatalogSong[] {
  if (songs.length < 2) return songs;
  const out: CatalogSong[] = [];
  const seen: Array<{ k: string; d: number }> = [];
  for (const s of songs) {
    const k = `${normForMatch(cleanTitle(s.title))}|${normArtist(stripTrailingTranslationParen(primaryArtist(s.artist)))}`;
    const d = Number(s.duration || 0);
    const dup = seen.find((x) => x.k === k && (!x.d || !d || Math.abs(x.d - d) <= 8));
    if (dup) continue;
    seen.push({ k, d });
    out.push(s);
  }
  return out;
}

function annotateLocalTis(db: Db, songs: CatalogSong[]): CatalogSong[] {
  if (!songs.length) return songs;
  let index: ReturnType<typeof buildMetaIndex> | null = null;
  const failedMap = readFailedAudioMap(db);
  const exact = db.prepare(
    `SELECT ti FROM tracks WHERE lower(title) = ? AND lower(artist) = ?
     ORDER BY (local_path IS NOT NULL AND local_path <> '') DESC, ti ASC LIMIT 1`
  );
  const attach = (s: CatalogSong, ti: number | undefined): CatalogSong => {
    if (ti === undefined) return { ...s, ti: undefined };
    const noAudio = failedMap.get(ti);
    return noAudio ? { ...s, ti, noAudio } : { ...s, ti };
  };
  const out = songs.map((s) => {
    const hit = exact.get(s.title.trim().toLowerCase(), s.artist.trim().toLowerCase()) as { ti: number } | undefined;
    if (hit) return attach(s, hit.ti);
    if (!index) index = buildMetaIndex(db);
    const rows = index.get(metaKeyOf(s.title, s.artist));
    if (!rows?.length) return attach(s, undefined);
    const local = rows.filter((r) => r.local_path);
    const pool = local.length ? local : rows;
    let best = pool[0];
    let bestD = Number.POSITIVE_INFINITY;
    for (const r of pool) {
      const d = r.duration && s.duration ? Math.abs(r.duration - s.duration) : 0;
      if (d < bestD) {
        bestD = d;
        best = r;
      }
    }
    const ok = !s.duration || !best.duration || bestD <= 10;
    return attach(s, ok ? best.ti : undefined);
  });
  return out;
}

/* ------------------------------ QQ 音乐兜底目录（网易云 405 时顶上） ------------------------------ */

/**
 * 2026-12-15：网易云搜索 405 风控之后，歌手页 / 专辑页的目录就只剩本地那几首。
 * QQ 音乐这边有两套能用的接口（实测）：
 *   · 歌手：smartbox 搜 singer → `GetSingerDetail`（名字/头像）→ `AlbumListServer.GetAlbumList`（专辑 + total）
 *           → 歌曲用 `searchQQ(歌手名)` 捞一遍再按歌手字段过滤（QQ 没有免费可用的「歌手热歌」接口）
 *   · 专辑：`AlbumSongList.GetAlbumSongList`（整张曲目表）+ `AlbumInfoServer.GetAlbumDetail`（发行日期/简介）
 * 走不通 / 风控（QQ 自己的限流是 subcode -10003）→ 返回 null，调用方保持原来的本地兜底。
 */
async function qqMusicu(payload: Record<string, unknown>, timeoutMs = 12_000): Promise<any> {
  const url = `https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&data=${encodeURIComponent(JSON.stringify(payload))}`;
  return fetchJson(url, 'https://y.qq.com/', timeoutMs);
}

function qqCover(albumMid: string): string {
  return albumMid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg?max_age=2592000` : '';
}

/** QQ 曲目（GetAlbumSongList 的 songInfo / 搜索命中两套形状）→ CatalogSong */
function qqSong(raw: any): CatalogSong | null {
  const info = raw?.songInfo ?? raw;
  const id = String(info?.mid || info?.songmid || '').trim();
  const title = String(info?.name || info?.songname || info?.title || '').trim();
  if (!id || !title) return null;
  const singers: any[] = Array.isArray(info?.singer) ? info.singer : Array.isArray(info?.singer_list) ? info.singer_list : [];
  const artist = singers.map((x) => String(x?.name || '')).filter(Boolean).join(' / ') || '未知艺人';
  const albumMid = String(info?.album?.mid || info?.albummid || '');
  return {
    source: 'qq',
    id,
    title,
    artist,
    album: String(info?.album?.name || info?.albumname || ''),
    duration: Math.max(0, Number(info?.interval || 0)),
    cover: qqCover(albumMid),
    // 专辑链接也用 QQ 的 albumMid：`albn:<mid>` 走 /api/album/info?id=<mid>（非纯数字 → QQ 分支）
    albumId: albumMid || undefined,
    albumMid: albumMid || undefined,
    inst: detectInstrumental({ title, subtitle: String(info?.subtitle || '') }),
  };
}

/** QQ 专辑完整曲目表（GetAlbumSongList，最多 100 首） */
async function qqAlbumSongs(albumMid: string): Promise<CatalogSong[]> {
  const j = await qqMusicu({
    comm: { ct: 24, cv: 0 },
    req: {
      module: 'music.musichallAlbum.AlbumSongList',
      method: 'GetAlbumSongList',
      param: { albumMid, begin: 0, num: 100, order: 2 },
    },
  });
  const list = j?.req?.data?.songList;
  if (!Array.isArray(list)) return [];
  return list.map(qqSong).filter(Boolean) as CatalogSong[];
}

/** QQ 专辑（按 albumMid 取）：曲目表 + 发行日期 / 简介 */
async function qqAlbumDetail(db: Db, albumMid: string): Promise<AlbumInfo | null> {
  try {
    const songs = await qqAlbumSongs(albumMid);
    if (!songs.length) return null;
    let name = '';
    let artist = '';
    let date = '';
    let intro = '';
    try {
      const j = await qqMusicu({
        comm: { ct: 24, cv: 0 },
        req: {
          module: 'music.musichallAlbum.AlbumInfoServer',
          method: 'GetAlbumDetail',
          param: { albumMid },
        },
      });
      const b = j?.req?.data?.basicInfo;
      if (b) {
        name = String(b.albumName || b.name || '');
        artist = String(b.singerName || '');
        date = String(b.publishDate || '');
        intro = String(b.desc || '');
      }
    } catch {
      /* 头部信息拿不到也把曲目表给出去 */
    }
    const first = songs[0];
    return {
      name: name || first.album || '',
      artist: artist || first.artist || '',
      date,
      intro,
      cover: qqCover(albumMid),
      source: 'qq',
      id: albumMid,
      songs: annotateLocalTis(db, songs),
    };
  } catch {
    return null;
  }
}

/** QQ 歌手目录：smartbox 搜歌手 → 详情 → 专辑列表 + 搜索来的歌曲 */
async function qqArtistInfo(db: Db, name: string): Promise<ArtistInfo | null> {
  const findSinger = async (q: string): Promise<{ mid: string; name: string } | null> => {
    const j = await fetchJson(
      `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=${encodeURIComponent(q)}&format=json`,
      'https://y.qq.com/',
      8000
    );
    const list: any[] = j?.data?.singer?.itemlist || [];
    const want = normForMatch(q);
    const hit = list.find((s) => {
      const n = normForMatch(String(s?.name || ''));
      return n && want && (n === want || n.includes(want) || want.includes(n));
    });
    return hit?.mid ? { mid: String(hit.mid), name: String(hit.name || q) } : null;
  };
  let singer = await findSinger(name);
  if (!singer) {
    const base = name.replace(/[（(][^）)]*[）)]/g, ' ').replace(/\s+/g, ' ').trim();
    if (base && base !== name) singer = await findSinger(base);
  }
  if (!singer) return null;

  let display = singer.name || name;
  try {
    const d = await qqMusicu({
      comm: { ct: 24, cv: 0 },
      req: {
        module: 'music.musichallSinger.SingerInfoInter',
        method: 'GetSingerDetail',
        param: { singer_mids: [singer.mid], ex_zp: 1 },
      },
    });
    const basic = d?.req?.data?.singer_list?.[0]?.basic_info;
    if (basic?.name) display = String(basic.name);
  } catch {
    /* 详情拿不到不影响后面 */
  }

  let albums: ArtistAlbumItem[] = [];
  let albumCount = 0;
  try {
    const a = await qqMusicu({
      comm: { ct: 24, cv: 0 },
      req: {
        module: 'music.musichallAlbum.AlbumListServer',
        method: 'GetAlbumList',
        param: { singerMid: singer.mid, begin: 0, num: 30, order: 0 },
      },
    });
    const list: any[] = a?.req?.data?.albumList || [];
    albumCount = Number(a?.req?.data?.total) || list.length;
    albums = list
      .map((x) => ({
        id: String(x?.albumMid || ''),
        name: String(x?.albumName || ''),
        date: String(x?.publishDate || ''),
        cover: qqCover(String(x?.albumMid || '')),
        size: Number(x?.totalNum) || 0,
      }))
      .filter((x) => x.id && x.name);
  } catch {
    /* 专辑列表拿不到就空着 */
  }

  /** 歌曲：QQ 没有免费可用的「歌手热歌」接口 → 用搜索按歌手名捞，命中里按歌手字段过滤（不够就不过滤） */
  let songs: CatalogSong[] = [];
  try {
    const hits = await searchQQ(singer.name, 30);
    const wantArtist = normArtist(stripTrailingTranslationParen(primaryArtist(name)));
    const matched = hits.filter((h) => {
      const a = normArtist(stripTrailingTranslationParen(primaryArtist(h.artist)));
      return a && (a.includes(wantArtist) || wantArtist.includes(a));
    });
    const pool = matched.length ? matched : hits;
    songs = pool.slice(0, 30).map((h) => ({ ...h, source: 'qq' as const }));
  } catch {
    /* 搜索失败就没有歌，至少还有专辑 */
  }

  if (!songs.length && !albums.length) return null;
  return {
    name: display,
    pic: `https://y.gtimg.cn/music/photo_new/T001R300x300M000${singer.mid}.jpg?max_age=2592000`,
    intro: '',
    fans: 0,
    source: 'qq',
    artistId: singer.mid,
    songCount: 0,
    albumCount,
    songs: annotateLocalTis(db, dedupeCatalogSongs(songs)),
    albums,
  };
}

/** 精确识别歌手查询：搜索词与平台歌手名（或去括号别名）匹配才返回，避免搜歌名时误触发歌手目录 */
export async function findOnlineArtist(q: string): Promise<OnlineArtistMatch | null> {
  const kw = q.trim();
  if (!kw || kw.length > 60) return null;
  const wantNorm = normForMatch(kw);
  const wantBase = normArtist(stripTrailingTranslationParen(primaryArtist(kw)));
  if (!wantNorm && !wantBase) return null;
  try {
    const ck = neteaseCookie();
    const j = await fetchJson(
      `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(kw)}&type=100&offset=0&limit=5&sub=false`,
      'https://music.163.com/',
      6000,
      ck ? { cookie: ck } : undefined
    );
    const list: any[] = Array.isArray(j?.result?.artists) ? j.result.artists : [];
    const hit = list.find((a) => {
      const name = String(a?.name || '').trim();
      if (!name) return false;
      const n = normForMatch(name);
      const base = normArtist(stripTrailingTranslationParen(primaryArtist(name)));
      const aliasHit = Array.isArray(a?.alias)
        ? a.alias.some((al: unknown) => {
            const s = String(al || '').trim();
            return s && (normForMatch(s) === wantNorm || (wantBase && normArtist(s) === wantBase));
          })
        : false;
      return n === wantNorm || (wantBase && base === wantBase) || aliasHit;
    });
    if (!hit?.id) return null;
    return {
      id: String(hit.id),
      name: String(hit.name || kw),
      pic: String(hit.picUrl || hit.img1v1Url || ''),
      songCount: Number(hit.musicSize || 0),
      albumCount: Number(hit.albumSize || 0),
      source: 'netease',
    };
  } catch {
    return null;
  }
}

/** 分页拉取歌手全部单曲（网易云 /api/v1/artist/songs，免登录每页最多 100 首；QQ 搜索兜底） */
export async function artistSongs(
  db: Db,
  opts: { name?: string; id?: string; offset?: number; limit?: number }
): Promise<{ songs: CatalogSong[]; total: number; more: boolean; artistId: string; source: string }> {
  const limit = Math.min(Math.max(Math.floor(Number(opts.limit) || 50), 1), 100);
  const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
  let artistId = String(opts.id || '').trim();
  const name = String(opts.name || '').trim();

  if (!artistId && name) {
    const info = cacheGet<ArtistInfo>(db, `pi:artist2:${name}`);
    if (info?.artistId && /^\d+$/.test(info.artistId)) artistId = info.artistId;
    if (!artistId) {
      const m = await findOnlineArtist(name);
      if (m?.id) artistId = m.id;
    }
  }

  if (artistId && /^\d+$/.test(artistId)) {
    try {
      const ck = neteaseCookie();
      const j = await fetchJson(
        `https://music.163.com/api/v1/artist/songs?id=${encodeURIComponent(artistId)}&order=hot&limit=${limit}&offset=${offset}`,
        'https://music.163.com/',
        10_000,
        ck ? { cookie: ck } : undefined
      );
      if (j && j.code === 200 && Array.isArray(j.songs)) {
        const mapped = (j.songs as any[]).map(neteaseSong).filter(Boolean) as CatalogSong[];
        const songs = annotateLocalTis(db, dedupeCatalogSongs(mapped));
        return {
          songs,
          total: Number(j.total || 0),
          more: Boolean(j.more),
          artistId,
          source: 'netease',
        };
      }
    } catch {
      /* 落到 QQ 兜底 */
    }
  }

  if (name && allowUpstream('qq').ok) {
    try {
      const page = Math.floor(offset / Math.min(limit, 50)) + 1;
      const perPage = Math.min(limit, 50);
      const hits = await searchQQ(name, perPage, page);
      const wantArtist = normArtist(stripTrailingTranslationParen(primaryArtist(name)));
      const matched = hits.filter((h) => {
        const a = normArtist(stripTrailingTranslationParen(primaryArtist(h.artist)));
        return a && wantArtist && (a.includes(wantArtist) || wantArtist.includes(a));
      });
      const pool = matched.length ? matched : hits;
      return {
        songs: annotateLocalTis(db, dedupeCatalogSongs(pool.map((h) => ({ ...h, source: 'qq' as const })))),
        total: 0,
        more: hits.length >= perPage,
        artistId: artistId || '',
        source: 'qq',
      };
    } catch {
      /* 空 */
    }
  }

  return { songs: [], total: 0, more: false, artistId: artistId || '', source: 'none' };
}

export async function artistInfo(db: Db, name: string): Promise<ArtistInfo> {
  const key = `pi:artist2:${name}`;
  /**
   * 「拿不到」的结果别钉 7 天：网易云 405 风控那几分钟里拉出来的空目录如果照常缓存，
   * 页面（歌手页/专辑页）会一直退化成本地聚合 —— 用户看到的就是「歌手只有一首 / 专辑曲目不全」。
   * 空结果只认 10 分钟，过了就重新问一次。
   */
  const hitRaw = cacheGetRaw<ArtistInfo>(db, key);
  const hit = catalogHitFresh(hitRaw) ? hitRaw!.v : undefined;
  if (hit) return { ...hit, songs: annotateLocalTis(db, dedupeCatalogSongs(hit.songs)) };
  const out: ArtistInfo = {
    name,
    pic: '',
    intro: '',
    fans: 0,
    source: 'none',
    songCount: 0,
    albumCount: 0,
    songs: [],
    albums: [],
  };
  try {
    const want = normForMatch(name);
    const pickArtist = (list: any[] | undefined) =>
      list?.find((a) => {
        const n = normForMatch(String(a?.name || ''));
        return n && want && (n === want || n.includes(want) || want.includes(n));
      });
    const searchArtist = async (q: string): Promise<any> => {
      const j = await fetchJson(
        `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(q)}&type=100&offset=0&limit=5&sub=false`,
        'https://music.163.com/'
      );
      return pickArtist(j?.result?.artists);
    };
    let artist = await searchArtist(name);
    if (!artist) {
      // 带别名括号的名字（`IVE (아이브)` / `星野源 (ほしの げん)`）：原样搜不到就剥掉括号再搜一次
      const base = name.replace(/[（(][^）)]*[）)]/g, ' ').replace(/\s+/g, ' ').trim();
      if (base && base !== name) artist = await searchArtist(base);
    }
    if (artist?.id) {
      out.artistId = String(artist.id);
      out.pic = String(artist.picUrl || artist.img1v1Url || '');
      out.source = 'netease';
      /** 艺人详情（hotSongs / musicSize）—— 405 风控时拿不到就等一下重试一次，别把空目录写进缓存 */
      let d: any = await fetchJson(`https://music.163.com/api/artist/${artist.id}`, 'https://music.163.com/').catch(() => null);
      if (!d?.artist) {
        await new Promise((r) => setTimeout(r, 500));
        d = await fetchJson(`https://music.163.com/api/artist/${artist.id}`, 'https://music.163.com/').catch(() => null);
      }
      if (d?.artist) {
        out.pic = String(d.artist.picUrl || out.pic);
        out.intro = String(d.artist.briefDesc || '');
        out.songCount = Number(d.artist.musicSize) || 0;
        out.albumCount = Number(d.artist.albumSize) || 0;
        const hot: any[] = Array.isArray(d.hotSongs) ? d.hotSongs : [];
        out.songs = annotateLocalTis(db, dedupeCatalogSongs(hot.map(neteaseSong).filter(Boolean) as CatalogSong[]));
      }
      /* 该艺人自己的专辑（不是歌单里出现过的专辑） */
      try {
        const al = await fetchJson(
          `https://music.163.com/api/artist/albums/${artist.id}?limit=30&offset=0`,
          'https://music.163.com/'
        );
        const list: any[] = Array.isArray(al?.hotAlbums) ? al.hotAlbums : [];
        out.albums = list
          .map((a) => ({
            id: String(a?.id ?? ''),
            name: String(a?.name || ''),
            date: msToDate(a?.publishTime),
            cover: String(a?.picUrl || a?.blurPicUrl || ''),
            size: Number(a?.size) || 0,
          }))
          .filter((a) => a.id && a.name);
      } catch {
        /* 专辑列表拿不到就先空着，前端退回本地聚合 */
      }
    }
  } catch {
    /* 网易云挂了就返回 none，前端显示本地聚合名 */
  }
  /**
   * 网易云没拿到（405 风控 / 搜不到 / hotSongs 空）→ **QQ 音乐兜底**（2026-12-15 用户问「网易云失效，QQ 音乐呢」）。
   * QQ 兜底的目录只缓存 30 分钟（见 QQ_FALLBACK_TTL_MS），网易云恢复会换回网易云那份。
   */
  if (out.songs.length === 0 && allowUpstream('qq').ok) {
    try {
      const q = await qqArtistInfo(db, name);
      if (q && (q.songs.length || q.albums.length)) Object.assign(out, q);
    } catch {
      /* QQ 也挂了就保持原样（页面会显示本地兜底 + 重试提示） */
    }
  }
  /**
   * 空目录不写缓存：2026-12-15 用户看到「IVE (아이브) 只有 3 首」——之前风控那几分钟拉到的
   * 空 hotSongs 被当成功结果缓存了（source=netease 但 songs=[]），之后每次打开都退化成本地聚合。
   * 只有真的拿到曲目才落缓存，拿不到下次打开就再问一次（页面自己会退避重试）。
   */
  if (out.source !== 'none' && out.songs.length > 0) cachePut(db, key, out);
  return out;
}

/* ------------------------------ 专辑 ------------------------------ */

export interface AlbumInfo {
  name: string;
  artist: string;
  date: string;
  intro: string;
  cover: string;
  source: string;
  /** 平台专辑 id（网易云） */
  id: string;
  /** 平台完整曲目表（QQ 兜底 / 取不到时为空） */
  songs: CatalogSong[];
}

/** 网易云专辑详情 /api/v1/album/<id>（免登录；要登录的 /api/album/<id> code -462 不用） */
async function neteaseAlbumDetail(db: Db, albumId: string): Promise<AlbumInfo | null> {
  try {
    const j = await fetchJson(
      `https://music.163.com/api/v1/album/${encodeURIComponent(albumId)}`,
      'https://music.163.com/'
    );
    const a = j?.album;
    if (!a) return null;
    const songs = (Array.isArray(j?.songs) ? j.songs : []).map(neteaseSong).filter(Boolean) as CatalogSong[];
    return {
      name: String(a.name || ''),
      artist: namesOf(a.artists) || String(a.artist?.name || ''),
      date: msToDate(a.publishTime),
      intro: String(a.description || a.briefDesc || ''),
      cover: String(a.picUrl || a.blurPicUrl || ''),
      source: 'netease',
      id: String(a.id || albumId),
      songs: annotateLocalTis(db, songs),
    };
  } catch {
    return null;
  }
}

export async function albumInfo(db: Db, name: string, artist: string, id = ''): Promise<AlbumInfo> {
  const key = id ? `pi:album2:id:${id}` : `pi:album2:${name}\u0001${artist}`;
  // 同 artistInfo：空曲目表（风控/QQ 兜底）只缓存 10 分钟，QQ 兜底 30 分钟，别把「专辑不全」钉 7 天
  const hitRaw = cacheGetRaw<AlbumInfo>(db, key);
  const hit = catalogHitFresh(hitRaw) ? hitRaw!.v : undefined;
  if (hit) return { ...hit, songs: annotateLocalTis(db, hit.songs) };
  let out: AlbumInfo = {
    name,
    artist,
    date: '',
    intro: '',
    cover: '',
    source: 'none',
    id: id || '',
    songs: [],
  };
  const want = normForMatch(name);
  const wantArtist = normArtist(stripTrailingTranslationParen(primaryArtist(artist)));

  /* 直接按平台专辑 id 取（从歌手页的专辑网格点进来时用） */
  if (id && /^\d+$/.test(id)) {
    const direct = await neteaseAlbumDetail(db, id);
    if (direct) {
      out = { ...direct, name: direct.name || name, artist: direct.artist || artist };
      cachePut(db, key, out);
      return out;
    }
  }
  /* 纯数字 = 网易云 album id；字母数字混排 = QQ 音乐的 albumMid（歌手页的 QQ 专辑卡点进来） */
  if (id && !/^\d+$/.test(id)) {
    const qd = await qqAlbumDetail(db, id);
    if (qd) {
      out = qd;
      cachePut(db, key, out);
      return out;
    }
  }

  /* 网易云：专辑搜索 type=10 拿 album id → /api/v1/album/<id> 拿完整曲目表 + 发行时间 / 简介 / 封面 */
  try {
    const qWithArtist = `${cleanTitle(name)} ${querySafeArtist(primaryArtist(artist))}`.trim() || cleanTitle(name);
    const qTitleOnly = cleanTitle(name);
    // 先「专辑名 + 艺人」，没命中再只用专辑名重试（艺人写法不准：UP 主 / 合作串 / 别名）
    const queries = qTitleOnly && qTitleOnly !== qWithArtist ? [qWithArtist, qTitleOnly] : [qWithArtist];
    for (const q of queries) {
      const j = await fetchJson(
        `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(q)}&type=10&offset=0&limit=8&sub=false`,
        'https://music.163.com/'
      );
      const list: any[] = j?.result?.albums;
      const album = list?.find((a) => {
        const n = normForMatch(String(a?.name || ''));
        if (!n || !want || !(n === want || n.includes(want) || want.includes(n))) return false;
        const an = normArtist(stripTrailingTranslationParen(primaryArtist(String(a?.artist?.name || ''))));
        return !wantArtist || !an || an === wantArtist || an.includes(wantArtist) || wantArtist.includes(an);
      });
      if (!album) continue;
      const detail = album.id ? await neteaseAlbumDetail(db, String(album.id)) : null;
      if (detail) {
        out = { ...detail, name: detail.name || name, artist: detail.artist || artist };
      } else {
        out.date = msToDate(album.publishTime);
        out.intro = String(album.description || album.briefDesc || '');
        out.cover = String(album.picUrl || album.blurPicUrl || '');
        out.id = String(album.id || '');
        out.source = 'netease';
      }
      break;
    }
  } catch {
    /* 落到 QQ */
  }

  /* QQ 兜底：搜专辑 → albumMid → AlbumSongList 拿**整张曲目表**（2026-12-15：以前这里只有日期/简介、没有歌） */
  if (out.source === 'none') {
    try {
      const q = `${cleanTitle(name)} ${querySafeArtist(primaryArtist(artist))}`.trim() || cleanTitle(name);
      const songs = await searchQQ(q, 5);
      const song = songs.find((h) => {
        const n = normForMatch(h.album);
        return n && want && (n === want || n.includes(want) || want.includes(n));
      });
      if (song?.albumMid) {
        const qd = await qqAlbumDetail(db, song.albumMid);
        if (qd) {
          out = { ...out, ...qd, name: qd.name || name, artist: qd.artist || artist };
        } else {
          // 曲目表拿不到（QQ 限流等）也把发行日期 / 简介 / 封面给上
          const j = await qqMusicu({
            comm: { ct: 24, cv: 0 },
            req: { module: 'music.musichallAlbum.AlbumInfoServer', method: 'GetAlbumDetail', param: { albumMid: song.albumMid } },
          });
          const b = j?.req?.data?.basicInfo;
          if (b) {
            out.date = String(b.publishDate || '');
            out.intro = String(b.desc || '');
            out.cover = qqCover(song.albumMid);
            out.id = song.albumMid;
            out.source = 'qq';
          }
        }
      }
    } catch {
      /* 保持 none */
    }
  }

  // 同 artistInfo：空曲目表（网易云 405 / QQ 兜底拿不到歌单）不落缓存，下次打开再问一次
  if (out.source !== 'none' && out.songs.length > 0) cachePut(db, key, out);
  return out;
}

/* ------------------------------ 歌词 ------------------------------ */

export interface LyricInfo {
  lrc: string;
  /** 中文译文（网易云 tlyric）；没有就是空串 */
  tlyric?: string;
  /** 网易云逐字歌词（YRC）；没有就是空串 */
  yrc?: string;
  /** 是否带回译文（前端据此决定要不要再补拉一次，规格书 v2 5.1） */
  hasTranslation?: boolean;
  src: string;
}

const LYRIC_CREDIT_LINE_RE =
  /^(?:作词|作曲|编曲|制作人|监制|出品|录音|混音|母带|和声|吉他|贝斯|鼓|键盘|弦乐|配唱|录音室|统筹|企划|发行|词|曲|演唱|原唱|词曲|谱曲|填词|lyrics?\s*(?:by)?|composer|composed\s*(?:by)?|arranger|producer|mixing|mastering|written\s*by|music\s*by|vocals?|songwriters?|lyricist)\s*[:：]/i;
const TIMESTAMPED_TEXT_RE = /^\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]\s*\S/m;
const LINE_TIME_PREFIX_RE = /^(?:\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\])+\s*/;

function looksForeignLyric(lrc: string): boolean {
  const bodyLines = String(lrc || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\[[^\]]*\]/g, '').trim())
    .filter((line) => line && !LYRIC_CREDIT_LINE_RE.test(line));
  if (!bodyLines.length) return false;
  let foreign = 0;
  for (const line of bodyLines) {
    if (/[\u3040-\u30ff\uac00-\ud7af]/.test(line) || /[a-zA-Z]{4,}/.test(line)) {
      foreign++;
    }
  }
  return foreign >= 3 || foreign / bodyLines.length >= 0.3;
}

function lyricCacheTtl(info: LyricInfo): number {
  if (!info.hasTranslation && !info.tlyric && looksForeignLyric(info.lrc)) {
    return MONO_FOREIGN_LYRIC_TTL_MS;
  }
  return CACHE_TTL_MS;
}

/** 清洗 QQ 翻译 LRC：解码实体，剔除占位 `//` 行、版权声明与无实际译文的时间戳行 */
function cleanQQTrans(raw: string): string {
  const decoded = decodeEntities(String(raw || ''));
  if (!decoded.trim()) return '';
  const kept: string[] = [];
  for (const rawLine of decoded.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (LINE_TIME_PREFIX_RE.test(line)) {
      const content = line.replace(LINE_TIME_PREFIX_RE, '').trim();
      if (!content || content === '//' || /^QQ音乐享有本翻译作品的著作权/i.test(content)) continue;
      kept.push(line);
      continue;
    }
    // 保留标准 LRC 元数据头（[ti:...] 等），剔除 [kana:...] 音译标签
    if (/^\[(?:ti|ar|al|by|offset):/i.test(line)) {
      kept.push(line);
    }
  }
  const joined = kept.join('\n');
  return TIMESTAMPED_TEXT_RE.test(joined) ? joined : '';
}

async function fetchQQLyric(songmid: string): Promise<{ lrc: string; tlyric: string } | null> {
  // 1) 主接口：musicu.fcg GetPlayLyricInfo（同时带回原文与 trans 中文译文，均为 base64）
  try {
    const j = await fetchJson(
      'https://u.y.qq.com/cgi-bin/musicu.fcg',
      'https://y.qq.com/',
      10_000,
      { 'content-type': 'application/json' },
      {
        method: 'POST',
        body: JSON.stringify({
          comm: { ct: 19, cv: 1859, uin: 0 },
          req: {
            module: 'music.musichallSong.PlayLyricInfo',
            method: 'GetPlayLyricInfo',
            param: { songMID: songmid, trans: 1, roma: 0, qrc: 0 },
          },
        }),
      }
    );
    const d = j?.req?.data;
    const rawLrc = typeof d?.lyric === 'string' && d.lyric ? Buffer.from(d.lyric, 'base64').toString('utf8') : '';
    const lrc = decodeEntities(rawLrc);
    if (lrc.trim()) {
      const rawTrans = typeof d?.trans === 'string' && d.trans ? Buffer.from(d.trans, 'base64').toString('utf8') : '';
      return { lrc, tlyric: cleanQQTrans(rawTrans) };
    }
  } catch {
    /* 落回 legacy fcg_query_lyric_new */
  }

  // 2) 回退：fcg_query_lyric_new（明文 LRC，部分曲目也有 trans）
  try {
    const j = await fetchJson(
      `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${encodeURIComponent(songmid)}&format=json&nobase64=1`,
      'https://y.qq.com/'
    );
    const lrc = typeof j?.lyric === 'string' ? decodeEntities(j.lyric) : '';
    if (lrc.trim()) {
      const tlyric = typeof j?.trans === 'string' ? cleanQQTrans(j.trans) : '';
      return { lrc, tlyric };
    }
  } catch {
    /* ignore */
  }
  return null;
}

export async function lyricSearch(
  db: Db,
  title: string,
  artist: string,
  dur: number,
  opts: { relax?: boolean } = {}
): Promise<LyricInfo> {
  // 增量补丁 边界 4：锁死在 B 站原视频的曲目，音频常带片头留白/MV 前奏，
  // 与在线标准专辑源的时长天然有偏差 —— 这类曲目放宽「时长差拒收」，避免大面积「暂无歌词」。
  const wantDur = opts.relax ? 0 : dur;
  const flag = opts.relax ? '|relax' : '';
  // 缓存键升版（pi:lyric6 / v4）：旧键里含无 trans 的 QQ 缓存与短命空缓存，自动绕开
  const key = `pi:lyric6:${normForMatch(title)}|${normForMatch(artist)}${flag}`;
  const hitRow = cacheGetRaw<LyricInfo>(db, key);
  if (hitRow?.v?.lrc && Date.now() - hitRow.at <= lyricCacheTtl(hitRow.v)) {
    return hitRow.v;
  }
  // meta-cache 里存双语 JSON（v4: 前缀 + 时间戳 + 来源；无译文外语歌走短 TTL）
  const fileKey = `v4:${normForMatch(title)}|${normForMatch(artist)}${flag}`;
  const filed = readLyricCache(fileKey);
  if (filed) {
    try {
      const parsed = JSON.parse(filed) as { v?: number; at?: number; lrc?: string; tlyric?: string; yrc?: string; src?: string };
      if (parsed?.v === 4 && parsed.lrc) {
        const cached: LyricInfo = {
          lrc: parsed.lrc,
          tlyric: parsed.tlyric || '',
          yrc: parsed.yrc || '',
          hasTranslation: Boolean(parsed.tlyric),
          src: parsed.src || 'cache',
        };
        if (Date.now() - (parsed.at || 0) <= lyricCacheTtl(cached)) {
          cachePut(db, key, cached);
          return cached;
        }
      }
    } catch {
      /* 旧格式忽略，走网络重取 */
    }
  }
  const out: LyricInfo = { lrc: '', src: 'none' };
  const ck = neteaseCookie();
  const titleOnlyQ = cleanTitle(title);
  const withArtistQ = `${titleOnlyQ} ${querySafeArtist(primaryArtist(artist))}`.trim() || titleOnlyQ;
  /**
   * 阶梯查询词：先「曲名 + 艺人」，搜不着再只用「曲名」重试一次（打分时也不带艺人）。
   *
   * B 站收藏夹来的曲目 artist 常常不是真歌手（UP 主 / 标题里削出来的错字 ——
   * 2026-12-15 的 ti 753 artist=「中文」），`matchScore(..., strictArtist:false)` 会因
   * 艺人不对扣到 3 分、被 5 分门槛整条拒掉，歌明明有词也显示「暂无歌词」。
   * 曲名够独特时只用曲名照样能命中，所以留这一次重试（第二轮 artist 传空 = 不做艺人扣分）。
   */
  const queries = withArtistQ !== titleOnlyQ
    ? [
        { q: withArtistQ, matchArtist: artist },
        { q: titleOnlyQ, matchArtist: '' },
      ]
    : [{ q: withArtistQ, matchArtist: artist }];

  for (const { q, matchArtist } of queries) {
    /* 网易云：搜歌 → song/lyric（同时取 tlyric 中文译文与 yrc 逐字时间轴） */
    try {
      const songs = await searchNetease(q, 10);
      for (const h of songs) {
        if (matchScore(title, matchArtist, wantDur, h.title, h.artist, h.duration, undefined, { strictArtist: false }) < 5) continue;
        const j = await fetchJson(
          `https://music.163.com/api/song/lyric?id=${encodeURIComponent(h.id)}&lv=1&kv=1&tv=-1&yv=1`,
          'https://music.163.com/',
          10_000,
          ck ? { cookie: ck } : undefined
        );
        const lrc = j?.lrc?.lyric;
        if (typeof lrc === 'string' && lrc.trim()) {
          out.lrc = lrc;
          out.src = 'netease';
          const tly = j?.tlyric?.lyric;
          if (typeof tly === 'string' && TIMESTAMPED_TEXT_RE.test(tly)) {
            out.tlyric = tly;
            out.hasTranslation = true;
          }
          const yrc = j?.yrc?.lyric;
          if (typeof yrc === 'string' && yrc.trim()) {
            out.yrc = yrc;
          }
          cachePut(db, key, out);
          writeLyricCache(
            fileKey,
            JSON.stringify({ v: 4, at: Date.now(), lrc, tlyric: out.tlyric || '', yrc: out.yrc || '', src: out.src })
          );
          return out;
        }
      }
    } catch {
      /* 落到 QQ */
    }

    /* QQ：搜歌 → songmid → GetPlayLyricInfo（同时取原文 + trans 中文译文） */
    try {
      const songs = await searchQQ(q, 10);
      for (const h of songs) {
        if (matchScore(title, matchArtist, wantDur, h.title, h.artist, h.duration, undefined, { strictArtist: false }) < 5) continue;
        const got = await fetchQQLyric(h.id);
        if (got?.lrc.trim()) {
          out.lrc = got.lrc;
          out.src = 'qq';
          if (got.tlyric) {
            out.tlyric = got.tlyric;
            out.hasTranslation = true;
          }
          cachePut(db, key, out);
          writeLyricCache(
            fileKey,
            JSON.stringify({ v: 4, at: Date.now(), lrc: out.lrc, tlyric: out.tlyric || '', src: out.src })
          );
          return out;
        }
      }
    } catch {
      /* 换下一个查询词 */
    }
  }

  // 拿不到歌词不写缓存，避免瞬时网络/风控失败把曲目钉死为「暂无歌词」
  return out;
}

/* ------------------------------ 封面 ------------------------------ */

export interface CoverInfo {
  cover: string;
  source: string;
}

const inflightCovers = new Map<string, Promise<CoverInfo>>();

export async function resolveCover(db: Db, title: string, artist: string): Promise<CoverInfo> {
  const key = `pi:cover:${normForMatch(title)}|${normForMatch(artist)}`;
  const hit = cacheGet<CoverInfo>(db, key);
  if (hit) return hit;
  const running = inflightCovers.get(key);
  if (running) return running;
  const job = (async (): Promise<CoverInfo> => {
    const q = `${cleanTitle(title)} ${querySafeArtist(primaryArtist(artist))}`.trim() || cleanTitle(title);
    const out: CoverInfo = { cover: '', source: 'none' };

    if (allowUpstream('netease').ok) {
      try {
        const songs = await searchNetease(q, 5);
        for (const h of songs) {
          if (matchScore(title, artist, 0, h.title, h.artist, h.duration) < 5) continue;
          // 优先复用搜索结果里已返回的 album.picUrl，省掉一次 neteaseSongCover RTT（2 倍提速）
          const pic = h.cover || (await neteaseSongCover(h.id));
          if (pic) {
            out.cover = pic;
            out.source = 'netease';
            cachePut(db, key, out);
            return out;
          }
        }
      } catch {
        /* 落到 QQ */
      }
    }

    if (allowUpstream('qq').ok) {
      try {
        const songs = await searchQQ(q, 5);
        for (const h of songs) {
          if (matchScore(title, artist, 0, h.title, h.artist, h.duration) < 5) continue;
          if (h.cover) {
            out.cover = h.cover;
            out.source = 'qq';
            cachePut(db, key, out);
            return out;
          }
        }
      } catch {
        /* 保持 none */
      }
    }

    return out;
  })().finally(() => inflightCovers.delete(key));
  inflightCovers.set(key, job);
  return job;
}

/* ------------------------------ 封面回填 ------------------------------ */

let backfillCoversRunning = false;

/**
 * 把库里「无封面 / B 站图床」的曲目换成主流平台封面。
 * 并发池（默认 4 并发 + 礼貌限流 + 单实例防重入），比旧串行循环提速 6x–10x。
 */
export async function backfillCovers(
  db: Db,
  opts: { limit?: number; throttleMs?: number; concurrency?: number; onProgress?: (done: number, total: number) => void } = {}
): Promise<{ total: number; updated: number; failed: number; localKept: number }> {
  if (backfillCoversRunning) return { total: 0, updated: 0, failed: 0, localKept: 0 };
  backfillCoversRunning = true;
  try {
    const rows = db
      .prepare(`SELECT ti, title, artist, local_path FROM tracks WHERE cover = '' OR cover LIKE '%hdslb.com%' OR cover LIKE '%biliimg.com%' ORDER BY ti`)
      .all() as Array<{ ti: number; title: string; artist: string; local_path: string | null }>;
    const target = rows.slice(0, opts.limit ?? rows.length);
    let updated = 0;
    let failed = 0;
    let localKept = 0;
    let done = 0;
    await runPool(target, {
      concurrency: opts.concurrency ?? 4,
      staggerMs: opts.throttleMs ? Math.min(opts.throttleMs, 150) : 80,
      shouldStop: () => !allowUpstream('netease').ok && !allowUpstream('qq').ok,
      worker: async (r) => {
        if (!db.prepare(`SELECT 1 FROM tracks WHERE ti = ?`).get(r.ti)) {
          opts.onProgress?.(++done, target.length);
          return;
        }
        if (r.local_path && existsSync(r.local_path) && hasEmbeddedCover(r.local_path)) {
          localKept++;
          opts.onProgress?.(++done, target.length);
          return;
        }
        const cover = await resolveCover(db, r.title, r.artist);
        if (cover.cover && db.prepare(`SELECT 1 FROM tracks WHERE ti = ?`).get(r.ti)) {
          db.prepare(`UPDATE tracks SET cover = ? WHERE ti = ?`).run(cover.cover, r.ti);
          updated++;
        } else {
          failed++;
        }
        opts.onProgress?.(++done, target.length);
      },
    });
    return { total: target.length, updated, failed, localKept };
  } finally {
    backfillCoversRunning = false;
  }
}

