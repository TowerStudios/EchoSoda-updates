/**
 * 听歌模式（常用 8 + 探索 12）—— 按主题从网易云「主题歌单」里取歌。
 *
 * 2026-12-16 用户反馈（1.docx 第 2/3 条）：
 *   「这些可以按照推荐生成，或者自创一些歌单在里面，每天可以都不一样或者固定，不要按照自己的曲库」
 *   「更多的模式按下去都是自己点过的，不是我要的类型」
 * 旧实现是在本机曲库里按关键词打分（resolveModeTracks）——曲库都是自己听过的，所以点开全是听过的。
 * 现在改成：网易云歌单搜索（type=1000）→ 拿相关性最高的一张主题歌单 → 解析歌单曲目 →
 * 跳过「听过的」（play_history）→ 入库（importOnlineHit，按「曲名+艺人」去重）。
 *
 *   1) 缓存：mode_mixes 表按 (key, date) 存当天结果；同一天不重复联网。
 *      日期变了 = 新的一批（「每天可以都不一样」）；同一天内固定。
 *   2) 网易云不可用（未登录 / 风控）→ 降级用网易云 / QQ 歌曲搜索（同样的主题词）；
 *      还不行就抛错，由前端退回原来的曲库打分兜底（resolveModeTracks），模式页不会空。
 *   3) 每张模式歌单只取 ~20 首；同一首歌（ti）不会重复进同一个模式。
 */
import type { Db } from './db.ts';
import { fmtDate } from './repo.ts';
import { neteaseCookie } from './netease-auth.ts';
import { resolveNeteasePlaylist } from './shareimport.ts';
import { importOnlineHit, searchOnline, type OnlineHit } from './musicsearch.ts';
import { detectInstrumental } from './instrumental.ts';
import { allowUpstream, noteUpstreamFailure, noteUpstreamSuccess } from './upstream-health.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** 每个模式要几首 */
const MODE_TRACKS = 20;

export interface ModeDef {
  key: string;
  name: string;
  /** 网易云歌单搜索词（主题歌单） */
  query: string;
}

/**
 * key 必须与 web/src/data/demo-mode.ts 的 MODES / MODE_CARDS 一致
 * （前端只用 key 来问数据服务要这一模式的曲目）。
 */
export const MODE_DEFS: ModeDef[] = [
  /* ---- 常用模式（8） ---- */
  { key: 'familiar', name: '熟悉模式', query: '经典老歌 怀旧金曲' },
  { key: 'fresh', name: '新鲜模式', query: '新歌 热门 歌单' },
  { key: 'commute', name: '通勤必听', query: '通勤必听' },
  { key: 'drive', name: '驾车', query: '车载 驾车 歌单' },
  { key: 'wake', name: '起床', query: '起床 清晨 歌单' },
  { key: 'emo', name: '深夜 EMO', query: '深夜 emo 歌单' },
  { key: 'dj', name: 'DJ模式', query: 'DJ 电音 舞曲' },
  { key: 'sleep', name: '助眠模式', query: '助眠 轻音乐' },

  /* ---- 探索更多模式（12） ---- */
  { key: 'kpop', name: 'K-Pop韩语流行', query: 'K-Pop 韩语流行' },
  { key: 'lesserafim', name: 'LE SSERAFIM', query: 'LE SSERAFIM' },
  { key: 'cpop', name: '华语流行精选', query: '华语流行 精选' },
  { key: 'wakeup', name: '起床', query: '元气清晨 起床' },
  { key: 'westpop', name: '欧美流行精选', query: '欧美流行 精选' },
  { key: 'jrock', name: '日语高燃', query: '日语 高燃 动漫' },
  { key: 'chill', name: 'Chill放松', query: 'Chill 放松' },
  { key: 'douyin', name: '抖音爆火韩语歌', query: '抖音 爆火 韩语歌' },
  { key: 'nightemo', name: '深夜 EMO', query: '深夜 emo 歌单' },
  { key: 'focus', name: '专注工作', query: '专注 工作 白噪音' },
  { key: 'commute2', name: '通勤必听', query: '通勤必听' },
  { key: 'weekend', name: '周末午后', query: '周末 午后' },
];

export interface ModeMixTrack {
  ti: number;
  why: string;
}

export interface ModeMix {
  key: string;
  name: string;
  date: string;
  /** netease_playlist / netease_search / qq_search */
  source: string;
  /** 歌单名 / 搜索词 */
  title: string;
  tracks: ModeMixTrack[];
  builtAt: string;
  /** false = 还没生成（列表接口只读缓存时会有） */
  built: boolean;
}

export function modeDefOf(key: string): ModeDef | undefined {
  return MODE_DEFS.find((m) => m.key === key);
}

/* ------------------------------ 读缓存 ------------------------------ */

function rowToMix(row: { key: string; date: string; name: string; title: string; source: string; tracks_json: string; built_at: string }): ModeMix {
  let tracks: ModeMixTrack[] = [];
  try {
    const arr = JSON.parse(row.tracks_json || '[]') as unknown;
    if (Array.isArray(arr)) tracks = arr as ModeMixTrack[];
  } catch {
    tracks = [];
  }
  return {
    key: row.key,
    name: row.name,
    date: row.date,
    source: row.source,
    title: row.title,
    tracks,
    builtAt: row.built_at,
    built: tracks.length > 0,
  };
}

/** 读某个模式当天的缓存（没有就返回 null；不联网） */
export function readModeMix(db: Db, key: string, date = fmtDate(new Date())): ModeMix | null {
  const row = db
    .prepare(`SELECT key, date, name, title, source, tracks_json, built_at FROM mode_mixes WHERE key = ? AND date = ?`)
    .get(key, date) as
    | { key: string; date: string; name: string; title: string; source: string; tracks_json: string; built_at: string }
    | undefined;
  if (!row) return null;
  const mix = rowToMix(row);
  return mix.tracks.length ? mix : null;
}

/** 列表页用：每个模式当天的缓存（没生成过的给 built:false，不触发联网） */
export function listModeMixes(db: Db): { date: string; modes: ModeMix[] } {
  const date = fmtDate(new Date());
  const modes = MODE_DEFS.map((def) => {
    const hit = readModeMix(db, def.key, date);
    if (hit) return { ...hit, name: def.name };
    return { key: def.key, name: def.name, date, source: '', title: '', tracks: [], builtAt: '', built: false };
  });
  return { date, modes };
}

function writeModeMix(db: Db, mix: ModeMix): void {
  db.prepare(
    `INSERT INTO mode_mixes (key, date, name, title, source, tracks_json, built_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key, date) DO UPDATE SET
       name = excluded.name, title = excluded.title, source = excluded.source,
       tracks_json = excluded.tracks_json, built_at = excluded.built_at`
  ).run(mix.key, mix.date, mix.name, mix.title, mix.source, JSON.stringify(mix.tracks), mix.builtAt);
}

/* ------------------------------ 生成 ------------------------------ */

interface PlaylistHit {
  id: string;
  name: string;
  trackCount: number;
  playCount: number;
}

/** 网易云歌单搜索（cloudsearch type=1000，与 musicsearch.ts 的歌曲搜索同一入口） */
async function searchNeteasePlaylists(q: string, limit: number): Promise<PlaylistHit[]> {
  const gate = allowUpstream('netease');
  if (!gate.ok) throw new Error(`网易云搜索熔断冷却中（剩余 ${Math.ceil(gate.waitMs / 1000)}s）：${gate.reason}`);
  const cookie = neteaseCookie();
  const res = await fetch('https://music.163.com/api/cloudsearch/pc', {
    method: 'POST',
    headers: {
      'user-agent': UA,
      referer: 'https://music.163.com/',
      'content-type': 'application/x-www-form-urlencoded',
      ...(cookie ? { cookie } : {}),
    },
    body: new URLSearchParams({ s: q, type: '1000', offset: '0', limit: String(limit) }).toString(),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`网易云歌单搜索 HTTP ${res.status}`);
  const j = (await res.json()) as any;
  if (typeof j?.code === 'number' && j.code !== 200) {
    noteUpstreamFailure('netease', `歌单搜索 code ${j.code}`, { immediate: j.code === 405 || j.code === -352 });
    throw new Error(`网易云歌单搜索被风控拦截（code ${j.code}）`);
  }
  noteUpstreamSuccess('netease');
  const arr = j?.result?.playlists;
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((p: any) => p && Number(p.id) > 0)
    .map((p: any) => ({
      id: String(p.id),
      name: String(p.name || `网易云歌单 ${p.id}`),
      trackCount: Number(p.trackCount || 0),
      playCount: Number(p.playCount || 0),
    }));
}

function playedSet(db: Db): Set<number> {
  const rows = db.prepare(`SELECT DISTINCT ti FROM play_history`).all() as Array<{ ti: number }>;
  return new Set(rows.map((r) => r.ti));
}

function hashOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 从候选里按日期做确定性洗牌取 n 首（同一天固定，换一天换一批） */
function pickByDate<T>(arr: T[], n: number, seed: string): T[] {
  const idx = arr.map((_, i) => i);
  const base = hashOf(seed);
  idx.sort((a, b) => (((base ^ (a + 1) * 2654435761) >>> 0) % 1009) - (((base ^ (b + 1) * 2654435761) >>> 0) % 1009));
  return idx.slice(0, n).map((i) => arr[i]);
}

function onlineHitOfShared(playlistId: string, i: number, s: { title: string; artist: string; album: string; duration: number; cover?: string }): OnlineHit {
  return {
    source: 'netease',
    id: `mode_${playlistId}_${i}`,
    title: s.title,
    artist: s.artist,
    album: s.album,
    duration: s.duration,
    cover: s.cover || '',
    inst: detectInstrumental({ title: s.title }),
  };
}

/** 把一批在线命中入库，跳过「听过的」与重复 ti；返回 { ti, why } 列表 */
async function importFresh(
  db: Db,
  hits: Array<{ hit: OnlineHit; why: string }>,
  played: Set<number>,
  seen: Set<number>,
  limit: number
): Promise<ModeMixTrack[]> {
  const out: ModeMixTrack[] = [];
  for (const { hit, why } of hits) {
    if (out.length >= limit) break;
    try {
      const { ti } = await importOnlineHit(db, hit);
      if (seen.has(ti) || played.has(ti)) continue;
      seen.add(ti);
      out.push({ ti, why });
    } catch {
      /* 单首入库失败不影响整张模式 */
    }
  }
  return out;
}

/** 用网易云歌单搜到的主题歌单建一张模式混排 */
async function buildFromPlaylists(db: Db, def: ModeDef, played: Set<number>, seen: Set<number>): Promise<{ tracks: ModeMixTrack[]; title: string } | null> {
  const cookie = neteaseCookie();
  let pls: PlaylistHit[] = [];
  try {
    pls = await searchNeteasePlaylists(def.query, 8);
  } catch {
    return null;
  }
  const usable = pls.filter((p) => p.trackCount >= 8 && p.trackCount <= 800).slice(0, 3);
  if (!usable.length) return null;
  const date = fmtDate(new Date());
  // 每天换一张（在相关性前 3 里按日期挑）；同一天固定
  const order = usable.map((_, i) => i).sort((a, b) => ((a + hashOf(date + def.key)) % 3) - ((b + hashOf(date + def.key)) % 3));
  for (const i of order) {
    const pl = usable[i];
    try {
      const shared = await resolveNeteasePlaylist(pl.id, cookie);
      const songs = shared.songs.filter((s) => s.title && s.title !== '未知曲目');
      if (!songs.length) continue;
      const picked = pickByDate(songs, Math.min(songs.length, MODE_TRACKS * 3), `${date}:${def.key}:${pl.id}`);
      const hits = picked.map((s, k) => ({
        hit: onlineHitOfShared(pl.id, k, s),
        why: `网易云歌单「${pl.name}」`,
      }));
      const tracks = await importFresh(db, hits, played, seen, MODE_TRACKS);
      if (tracks.length) return { tracks, title: pl.name };
    } catch {
      /* 这张歌单解析失败就换下一张 */
    }
  }
  return null;
}

/** 网易云歌单不可用时的降级：按主题词做歌曲搜索（网易云 + QQ） */
async function buildFromSongSearch(db: Db, def: ModeDef, played: Set<number>, seen: Set<number>): Promise<{ tracks: ModeMixTrack[]; title: string; source: string } | null> {
  let r: Awaited<ReturnType<typeof searchOnline>>;
  try {
    r = await searchOnline(def.query, 20);
  } catch {
    return null;
  }
  const hits: Array<{ hit: OnlineHit; why: string }> = [];
  for (const h of r.netease) hits.push({ hit: h, why: `网易云搜索「${def.query}」` });
  for (const h of r.qq) hits.push({ hit: h, why: `QQ 音乐搜索「${def.query}」` });
  if (!hits.length) return null;
  const tracks = await importFresh(db, hits, played, seen, MODE_TRACKS);
  if (!tracks.length) return null;
  const source = r.netease.length ? 'netease_search' : 'qq_search';
  return { tracks, title: def.query, source };
}

const inflight = new Map<string, Promise<ModeMix | null>>();

/**
 * 取某个模式当天的混排：有当天缓存直接用；没有就联网生成并落 mode_mixes。
 * 失败返回 null（前端退回曲库打分兜底）。
 */
export async function ensureModeMix(db: Db, key: string, opts: { refresh?: boolean } = {}): Promise<ModeMix | null> {
  const def = modeDefOf(key);
  if (!def) return null;
  const date = fmtDate(new Date());
  if (!opts.refresh) {
    const cur = readModeMix(db, key, date);
    if (cur) return { ...cur, name: def.name };
  }
  const flightKey = `${key}:${date}:${opts.refresh ? 'r' : 'n'}`;
  const running = inflight.get(flightKey);
  if (running) return await running;

  const job = (async (): Promise<ModeMix | null> => {
    const played = playedSet(db);
    const seen = new Set<number>();
    let tracks: ModeMixTrack[] = [];
    let source = '';
    let title = '';
    const got = await buildFromPlaylists(db, def, played, seen);
    if (got) {
      tracks = got.tracks;
      title = got.title;
      source = 'netease_playlist';
    } else {
      const alt = await buildFromSongSearch(db, def, played, seen);
      if (alt) {
        tracks = alt.tracks;
        title = alt.title;
        source = alt.source;
      }
    }
    if (!tracks.length) return null;
    const mix: ModeMix = {
      key,
      name: def.name,
      date,
      source,
      title,
      tracks,
      builtAt: new Date().toISOString(),
      built: true,
    };
    writeModeMix(db, mix);
    return mix;
  })();
  inflight.set(flightKey, job);
  try {
    return await job;
  } finally {
    inflight.delete(flightKey);
  }
}

/** 强制重刷某个模式（POST /api/modes/:key/refresh） */
export async function rebuildModeMix(db: Db, key: string): Promise<ModeMix | null> {
  return await ensureModeMix(db, key, { refresh: true });
}
