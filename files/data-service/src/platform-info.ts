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
import { cleanTitle, decodeEntities, matchScore, normForMatch } from './match.ts';
import { neteaseSongCover, searchNetease, searchQQ } from './musicsearch.ts';
import { neteaseCookie } from './netease-auth.ts';
import { readLyricCache, writeLyricCache } from './metacache.ts';
import { allowUpstream, runPool } from './upstream-health.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
/** 外语歌暂未拿到译文时缩短缓存有效期（15 分钟），避免上游抖动或限流把无译文结果锁死 7 天 */
const MONO_FOREIGN_LYRIC_TTL_MS = 15 * 60 * 1000;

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

/* ------------------------------ 艺人 ------------------------------ */

export interface ArtistInfo {
  name: string;
  pic: string;
  intro: string;
  fans: number;
  source: string;
}

export async function artistInfo(db: Db, name: string): Promise<ArtistInfo> {
  const key = `pi:artist:${name}`;
  const hit = cacheGet<ArtistInfo>(db, key);
  if (hit) return hit;
  const out: ArtistInfo = { name, pic: '', intro: '', fans: 0, source: 'none' };
  try {
    const j = await fetchJson(
      `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(name)}&type=100&offset=0&limit=5&sub=false`,
      'https://music.163.com/'
    );
    const list: any[] = j?.result?.artists;
    const want = normForMatch(name);
    const artist = list?.find((a) => {
      const n = normForMatch(String(a?.name || ''));
      return n && want && (n === want || n.includes(want) || want.includes(n));
    });
    if (artist?.id) {
      out.pic = String(artist.picUrl || artist.img1v1Url || '');
      out.source = 'netease';
      try {
        const d = await fetchJson(`https://music.163.com/api/artist/${artist.id}`, 'https://music.163.com/');
        out.pic = String(d?.artist?.picUrl || out.pic);
        out.intro = String(d?.artist?.briefDesc || '');
      } catch {
        /* 详情拿不到也不影响头像 */
      }
    }
  } catch {
    /* 网易云挂了就返回 none，前端显示本地聚合名 */
  }
  if (out.source !== 'none') cachePut(db, key, out);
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
}

export async function albumInfo(db: Db, name: string, artist: string): Promise<AlbumInfo> {
  const key = `pi:album:${name}\u0001${artist}`;
  const hit = cacheGet<AlbumInfo>(db, key);
  if (hit) return hit;
  const out: AlbumInfo = { name, artist, date: '', intro: '', cover: '', source: 'none' };
  const want = normForMatch(name);
  const wantArtist = normForMatch(artist);

  /* 网易云：专辑搜索 type=10，publishTime / description / picUrl 都在结果里，无需详情接口 */
  try {
    const q = `${cleanTitle(name)} ${cleanTitle(artist)}`.trim() || cleanTitle(name);
    const j = await fetchJson(
      `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(q)}&type=10&offset=0&limit=8&sub=false`,
      'https://music.163.com/'
    );
    const list: any[] = j?.result?.albums;
    const album = list?.find((a) => {
      const n = normForMatch(String(a?.name || ''));
      if (!n || !want || !(n === want || n.includes(want) || want.includes(n))) return false;
      const an = normForMatch(String(a?.artist?.name || ''));
      return !wantArtist || !an || an === wantArtist || an.includes(wantArtist) || wantArtist.includes(an);
    });
    if (album) {
      const t = Number(album.publishTime);
      out.date = Number.isFinite(t) && t > 0 ? new Date(t).toISOString().slice(0, 10) : '';
      out.intro = String(album.description || album.briefDesc || '');
      out.cover = String(album.picUrl || album.blurPicUrl || '');
      out.source = 'netease';
    }
  } catch {
    /* 落到 QQ */
  }

  /* QQ 兜底：搜歌 → albummid → AlbumInfoServer 拿 publishDate + desc */
  if (out.source === 'none') {
    try {
      const q = `${cleanTitle(name)} ${cleanTitle(artist)}`.trim() || cleanTitle(name);
      const songs = await searchQQ(q, 5);
      const song = songs.find((h) => {
        const n = normForMatch(h.album);
        return n && want && (n === want || n.includes(want) || want.includes(n));
      });
      if (song?.albumMid) {
        const data = {
          req_0: { module: 'music.musichallAlbum.AlbumInfoServer', method: 'GetAlbumDetail', param: { albumMid: song.albumMid } },
        };
        const j = await fetchJson(
          `https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&data=${encodeURIComponent(JSON.stringify(data))}`,
          'https://y.qq.com/'
        );
        const b = j?.req_0?.data?.basicInfo;
        if (b) {
          out.date = String(b.publishDate || '');
          out.intro = String(b.desc || '');
          out.cover = `https://y.gtimg.cn/music/photo_new/T002R300x300M000${song.albumMid}.jpg?max_age=2592000`;
          out.source = 'qq';
        }
      }
    } catch {
      /* 保持 none */
    }
  }

  if (out.source !== 'none') cachePut(db, key, out);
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
  /^(?:作词|作曲|编曲|制作人|监制|出品|录音|混音|母带|和声|吉他|贝斯|鼓|键盘|弦乐|配唱|录音室|统筹|企划|发行|词|曲|演唱|原唱|lyrics?\s*(?:by)?|composer|arranger|producer|mixing|mastering|written\s*by|music\s*by|vocals?)\s*[:：]/i;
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
  const q = `${cleanTitle(title)} ${cleanTitle(artist)}`.trim() || cleanTitle(title);
  const ck = neteaseCookie();

  /* 网易云：搜歌 → song/lyric（同时取 tlyric 中文译文与 yrc 逐字时间轴） */
  try {
    const songs = await searchNetease(q, 10);
    for (const h of songs) {
      if (matchScore(title, artist, wantDur, h.title, h.artist, h.duration, undefined, { strictArtist: false }) < 5) continue;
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
      if (matchScore(title, artist, wantDur, h.title, h.artist, h.duration, undefined, { strictArtist: false }) < 5) continue;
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
    /* 保持 none */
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
    const q = `${cleanTitle(title)} ${cleanTitle(artist)}`.trim() || cleanTitle(title);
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

