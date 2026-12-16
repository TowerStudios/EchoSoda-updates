/**
 * 每日推荐（日推）源头 —— 网易云。
 *
 * 参照 EchoRadio `backend/src/services/listeningCharts.ts` 的 `getDailyRecommendations()`（441-616 行）：
 *   1) 登录了网易云 → 网易云原生「每日推荐歌曲」（EchoRadio 走开放平台
 *      `/openapi/music/basic/recommend/songlist/get/v2`）；
 *   2) 拿不到 → 混合：本机曲库按画像挑 ~40% + 网易云歌单/榜单 ~60%；
 *   3) 缓存按日期（`daily_recommend_cache` + rev），同一天不重算。
 *
 * EchoSoda 没有网易云开放平台凭证，沿用同一个账号的扫码登录 Cookie 走网页接口：
 *   1) GET music.163.com/api/v3/discovery/recommend/songs        —— 每日推荐歌曲（要登录）
 *   2) GET music.163.com/api/v1/discovery/recommend/resource     —— 推荐歌单（要登录）
 *      拿不到就退回 /api/personalized/playlist（不登录也有）
 *   3) 还不行 → 本机曲库按画像挑 15 首（importer 里的老规则）兜底，日推永远不为空
 *
 * EchoSoda 的 daily 表存的是 ti（tracks 主键）：网易云来的歌先过 `importOnlineHit`
 * （按「曲名 + 艺人」去重、已存在就复用原 ti、清洗元数据照旧），再写成 `{ti, why}`。
 */
import type { Db } from './db.ts';
import { scalar, tx } from './db.ts';
import { fmtDate, readDaily } from './repo.ts';
import { neteaseCookie } from './netease-auth.ts';
import { importOnlineHit } from './musicsearch.ts';
import { resolveNeteasePlaylist } from './shareimport.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export interface DailyEntry {
  ti: number;
  why: string;
}

export interface DailyBuildResult {
  date: string;
  modeLabel: string;
  tracks: DailyEntry[];
  /** netease_daily = 网易云每日推荐歌曲；netease_playlist = 网易云推荐歌单；library = 本机曲库兜底 */
  source: 'netease_daily' | 'netease_playlist' | 'library';
  /** 上一级为什么没过（排查用，不写库） */
  notes: string[];
}

interface NcmSong {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  cover: string;
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function ncmJson(url: string, cookie: string, timeoutMs = 8000): Promise<any> {
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      referer: 'https://music.163.com/',
      accept: 'application/json,text/plain,*/*',
      ...(cookie ? { cookie } : {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`网易云接口 HTTP ${res.status}`);
  const text = (await res.text()).replace(/^\uFEFF/, '').trim();
  if (!text.startsWith('{') && !text.startsWith('[')) throw new Error('网易云返回的不是 JSON');
  return JSON.parse(text);
}

function artistNames(list: unknown): string {
  if (!Array.isArray(list)) return '';
  return list
    .map((a: any) => (a && typeof a.name === 'string' ? a.name.trim() : ''))
    .filter(Boolean)
    .join('、');
}

function songOfDaily(r: any): NcmSong {
  return {
    id: String(r?.id ?? ''),
    title: String(r?.name ?? '').replace(/\s+/g, ' ').trim(),
    artist: artistNames(r?.ar ?? r?.artists) || '未知艺人',
    album: String(r?.al?.name ?? r?.album?.name ?? '').trim(),
    duration: Math.round(Number(r?.dt ?? r?.duration ?? 0) / 1000) || 0,
    cover: String(r?.al?.picUrl ?? r?.album?.picUrl ?? ''),
  };
}

/** 网易云「每日推荐歌曲」（需要登录 Cookie：没登录时接口只回 code 301） */
export async function fetchNeteaseDailySongs(limit = 30): Promise<NcmSong[]> {
  const cookie = neteaseCookie();
  if (!cookie) return [];
  const j = await ncmJson(`https://music.163.com/api/v3/discovery/recommend/songs?limit=${limit}`, cookie);
  if (j?.code !== 200) throw new Error(`网易云每日推荐 code=${j?.code ?? '?'} ${j?.message ?? ''}`);
  const arr = j?.data?.dailySongs;
  if (!Array.isArray(arr)) return [];
  return arr.map(songOfDaily).filter((s) => s.id && s.title);
}

/** 网易云「推荐歌单」：登录态走 discovery/recommend/resource，拿不到退回 personalized/playlist */
export async function fetchNeteaseRecommendPlaylists(): Promise<Array<{ id: string; name: string }>> {
  const cookie = neteaseCookie();
  if (!cookie) return [];
  let arr: any[] | null = null;
  try {
    const j = await ncmJson('https://music.163.com/api/v1/discovery/recommend/resource', cookie, 8000);
    if (j?.code === 200 && Array.isArray(j.recommend) && j.recommend.length) arr = j.recommend;
  } catch {
    /* 登录态拿不到就退回公开入口 */
  }
  if (!arr) {
    const j = await ncmJson('https://music.163.com/api/personalized/playlist?limit=10', cookie, 8000);
    if (Array.isArray(j?.result)) arr = j.result;
  }
  if (!arr) return [];
  return arr
    .filter((p: any) => Number(p?.id) > 0)
    .map((p: any) => ({ id: String(p.id), name: String(p.name || `网易云歌单 ${p.id}`) }));
}

/** 网易云曲目 → 曲库 ti（importOnlineHit 去重：库里有就复用，没有就入库一条） */
async function toDailyEntries(
  db: Db,
  songs: NcmSong[],
  limit: number,
  whyOf: (s: NcmSong) => string,
  played?: Set<number>
): Promise<DailyEntry[]> {
  const out: DailyEntry[] = [];
  const seen = new Set<number>();
  for (const s of songs) {
    if (out.length >= limit) break;
    if (!s.title) continue;
    try {
      const { ti } = await importOnlineHit(db, {
        source: 'netease',
        id: s.id,
        title: s.title,
        artist: s.artist || '未知艺人',
        album: s.album,
        duration: s.duration,
        cover: s.cover,
      });
      if (seen.has(ti)) continue;
      seen.add(ti);
      // 「推荐点下去都是点过的」：在播放历史里的曲目不再进日推
      if (played?.has(ti)) continue;
      out.push({ ti, why: whyOf(s) });
    } catch {
      /* 单首落库失败不影响整批 */
    }
  }
  return out;
}

/** 听过的曲目（play_history 里的 ti）—— 日推与听歌模式都跳过它们 */
function playedSet(db: Db): Set<number> {
  const rows = db.prepare(`SELECT DISTINCT ti FROM play_history`).all() as Array<{ ti: number }>;
  return new Set(rows.map((r) => r.ti));
}

/** 本机曲库按画像挑（同 importer 的规则：同艺人最多 2 首），网易云不可用时的兜底 */
function pickFromLibrary(db: Db, limit: number): DailyEntry[] {
  const rows = db
    .prepare(`SELECT ti, artist FROM tracks WHERE hist_only = 0 ORDER BY ti`)
    .all() as unknown as Array<{ ti: number; artist: string }>;
  const tag =
    (db.prepare(`SELECT tags_json FROM profile WHERE id = 1`).get() as { tags_json?: string } | undefined)?.tags_json || '[]';
  let firstTag = '';
  try {
    const arr = JSON.parse(tag) as unknown;
    if (Array.isArray(arr) && typeof arr[0] === 'string') firstTag = arr[0];
  } catch {
    /* ignore */
  }
  const played = playedSet(db);
  const perArtist = new Map<string, number>();
  const out: DailyEntry[] = [];
  const seen = new Set<number>();
  const take = (r: { ti: number; artist: string }, why: string): void => {
    if (out.length >= limit || seen.has(r.ti)) return;
    const used = perArtist.get(r.artist) || 0;
    if (used >= 2) return;
    perArtist.set(r.artist, used + 1);
    seen.add(r.ti);
    out.push({ ti: r.ti, why });
  };
  // 先挑没听过的（用户口径：推荐点开不该都是听过的）；不够再用听过的补齐，保证日推永远 15 首
  for (const r of rows) if (!played.has(r.ti)) take(r, `曲库未听 · 契合「${firstTag || '本机曲库'}」`);
  for (const r of rows) if (played.has(r.ti)) take(r, `曲库偏爱 · 契合「${firstTag || '本机曲库'}」`);
  return out;
}

function writeDaily(db: Db, date: string, modeLabel: string, tracks: DailyEntry[]): void {
  tx(db, () => {
    db.prepare(
      `INSERT INTO daily (date, mode_label, tracks_json) VALUES (?, ?, ?)
       ON CONFLICT(date) DO UPDATE SET mode_label = excluded.mode_label, tracks_json = excluded.tracks_json`
    ).run(date, modeLabel, JSON.stringify(tracks));
  });
}

/**
 * 重建今天的日推：网易云每日推荐 → 网易云推荐歌单 → 本机曲库兜底。
 * 全程 15s 上限：网易云慢/挂时宁可退回兜底，也不能把 /api/bootstrap 拖住。
 *
 * 2026-12-16：用户反馈「推荐点下去都是点过的」→ 三个来源都跳过 play_history 里听过的曲目；
 * 某个来源挑不满 15 首就接着往下补（未听过的曲库曲目补位），保证日推永远满 15 首。
 */
export async function rebuildDaily(db: Db, opts: { limit?: number } = {}): Promise<DailyBuildResult> {
  const limit = Math.min(Math.max(opts.limit ?? 15, 5), 30);
  const date = fmtDate(new Date());
  const notes: string[] = [];
  const deadline = Date.now() + 15_000;
  const left = () => Date.now() < deadline;
  const played = playedSet(db);

  const picked: DailyEntry[] = [];
  const seen = new Set<number>();
  const addAll = (list: DailyEntry[]): void => {
    for (const e of list) {
      if (picked.length >= limit) return;
      if (seen.has(e.ti)) continue;
      seen.add(e.ti);
      picked.push(e);
    }
  };
  let source: DailyBuildResult['source'] = 'library';
  let modeLabel = '按你的曲库画像挑的（网易云没连上）';

  // 1) 网易云「每日推荐歌曲」—— 多要一些（50 首），过滤掉听过的之后仍够 15 首
  if (neteaseCookie()) {
    try {
      const songs = await fetchNeteaseDailySongs(50);
      if (songs.length) {
        const tracks = await toDailyEntries(db, songs, limit, (s) => `网易云每日推荐 · ${s.artist}`, played);
        if (tracks.length) {
          addAll(tracks);
          source = 'netease_daily';
          modeLabel = '网易云每日推荐 · 按你的网易云账号听歌记录生成';
        } else {
          notes.push('网易云每日推荐歌曲都听过了 / 没能对上曲库');
        }
      } else {
        notes.push('网易云每日推荐为空');
      }
    } catch (err) {
      notes.push(`网易云每日推荐失败：${errText(err)}`);
    }
  } else {
    notes.push('网易云未登录');
  }

  // 2) 网易云「推荐歌单」（取前两张，曲目并成今天日推）—— 同样要登录（没登录不联网，直接兜底）
  if (picked.length < limit && left() && neteaseCookie()) {
    try {
      const lists = await fetchNeteaseRecommendPlaylists();
      let used = '';
      for (const pl of lists.slice(0, 2)) {
        if (picked.length >= limit || !left()) break;
        try {
          const shared = await resolveNeteasePlaylist(pl.id, neteaseCookie());
          const songs: NcmSong[] = shared.songs.map((s, i) => ({
            id: `${pl.id}_${i}`,
            title: s.title,
            artist: s.artist,
            album: s.album,
            duration: s.duration,
            cover: s.cover || '',
          }));
          const got = await toDailyEntries(
            db,
            songs.slice(0, 60),
            limit - picked.length,
            (s) => `网易云推荐歌单「${pl.name}」· ${s.artist}`,
            played
          );
          if (got.length) used = used || pl.name;
          addAll(got);
        } catch (err) {
          notes.push(`网易云推荐歌单 ${pl.id} 失败：${errText(err)}`);
        }
      }
      if (used && source === 'library') {
        source = 'netease_playlist';
        modeLabel = `网易云推荐歌单「${used}」`;
      } else if (!used) {
        notes.push('网易云推荐歌单没有可用曲目');
      }
    } catch (err) {
      notes.push(`网易云推荐歌单失败：${errText(err)}`);
    }
  }

  // 3) 本机曲库兜底（老规则）：没听过的优先，不够再用听过的补齐
  if (picked.length < limit) addAll(pickFromLibrary(db, limit));

  const tracks = picked.slice(0, limit);
  writeDaily(db, date, modeLabel, tracks);
  return { date, modeLabel, tracks, source, notes };
}

let inflight: Promise<DailyBuildResult | null> | null = null;

/**
 * 保证「今天」的日推存在：有今天的行就直接返回（不联网）；没有（或空）就现建一次。
 * 同一时刻只跑一个（/api/bootstrap 和 /api/daily 可能同时进来）。
 *
 * 2026-12-16：如果今天的日推里混进了「听过的」曲目（老版本建的 / 用户刚播过），
 * 当天自动重建一次换成没听过的（每天最多一次，meta 打标记防抖）。
 */
export async function ensureDaily(db: Db, opts: { refresh?: boolean; limit?: number } = {}): Promise<void> {
  const cur = readDaily(db);
  const today = fmtDate(new Date());
  const played = playedSet(db);
  const hasPlayed = cur.tracks.some((t) => played.has(t.ti));
  const marker = `daily_fresh:${today}`;
  const alreadyRefilled = scalar<string>(db, `SELECT value FROM meta WHERE key = ?`, [marker]) === '1';
  const needRefill = cur.date === today && hasPlayed && !alreadyRefilled;
  if (!opts.refresh && cur.tracks.length > 0 && cur.date === today && !needRefill) return;
  if (inflight) {
    await inflight;
    return;
  }
  inflight = (async () => {
    try {
      return await rebuildDaily(db, opts);
    } catch {
      return null;
    }
  })();
  try {
    await inflight;
  } finally {
    inflight = null;
    if (needRefill) {
      try {
        db.prepare(`INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run(marker);
      } catch {
        /* 标记写失败不影响日推本身 */
      }
    }
  }
}
