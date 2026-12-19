/**
 * 读模型：把库里的行整理成前端要的形状。
 *
 * 字段名刻意沿用原型（汽水音乐PC主界面.html）里的短名：t / a / al / dur / cv / c / hue / list。
 * 这样 React 组件从原型的 HTML 字符串搬过来几乎不用改取值，迁移风险最低。
 */
import type { Db } from './db.ts';
import { parseJson, scalar, tx } from './db.ts';
import { detectLanguage, languageSrcOf, normalizeLanguage, type LangSource, type TrackLanguage } from './langdet.ts';
import { artistKeyOf, cleanMetaOf } from './clean.ts';
import { ensureSongCatalog } from './catalog.ts';
import { tagStats, type TagStatsDTO } from './tagdim.ts';

/* ------------------------------- DTO ------------------------------- */

export type RgbPair = [string, string];

export interface TrackDTO {
  ti: number;
  id: string;
  t: string;
  /** 清洗后曲名（剥掉 B 站标题里的「官方MV / Hi-Res」等噪音）。非搜索页展示用这个，搜索页才给原始标题 */
  ct: string;
  a: string;
  /** 清洗后主艺人。同 ct 的口径 */
  ca: string;
  /** 艺人分组键（去掉括注、归一大小写与全半角）：`BIGBANG` 与 `BIGBANG (빅뱅)` 同键 */
  ak: string;
  /** 艺人来历（clean.ts ArtistSrc）：uploader / unknown 表示这条艺人不可信、待校对 */
  artSrc: string;
  al: string;
  dur: number;
  cv: string;
  hue: number;
  c: RgbPair;
  tags: string[];
  histOnly: boolean;
  src?: string;
  /** P1：该曲目是否处于 B 站直链锁定态（前端可显示「已锁定」标记并放宽歌词时长） */
  locked?: boolean;
  /** 规格书 v2：纯伴奏版本标记（歌单里只对它显示「纯伴奏」标签） */
  inst: boolean;
  /** 曲目语种（langdet.ts 判定后落库）：zh / en / ja / ko / instrumental / other */
  lang: TrackLanguage;
  /** auto = 规则判定；lyric = 歌词文本证据；platform = 平台（QQ）语种；user = 用户手改 */
  langSrc: LangSource;
  /** 已确认无可用音源的失败原因（仅无本地文件且 audio_cache 在当前规则版本失败时存在） */
  noAudio?: string;
}

const BILI_COVER = /hdslb\.com|biliimg\.com/i;

export interface PlaylistDTO {
  idx: number;
  /** 真实主键，写操作（改名/加歌/删歌）用它 */
  id: number;
  name: string;
  desc: string;
  source: string;
  tags: string[];
  plays: number;
  owner: string;
  collected: string;
  list: number[];
  cv: string;
  /** true = 用户设置过自定义封面 */
  customCover?: boolean;
  c: RgbPair;
}

export interface ArtistDTO {
  idx: number;
  name: string;
  following: number;
  fans: number;
  intro: string;
  count: number;
  tracks: number[];
  cv: string;
  c: RgbPair;
}

export interface AlbumDTO {
  idx: number;
  name: string;
  artist: string;
  date: string;
  intro: string;
  list: number[];
  cv: string;
  c: RgbPair;
}

export interface HistoryDTO {
  ti: number;
  t: string;
  a: string;
  at: string;
  trigger: string;
}

export interface HistoryDayDTO {
  label: string;
  list: number[];
  count: number;
}

export interface DailyDTO {
  date: string;
  modeLabel: string;
  tracks: Array<{ ti: number; why: string }>;
}

export interface ProfileDTO {
  tags: string[];
  description: string;
  topArtists: string[];
  diversity: number;
}

export interface BootstrapDTO {
  generatedAt: string;
  source: string;
  stats: {
    tracks: number;
    playlists: number;
    artists: number;
    albums: number;
    history: number;
    historyOnly: number;
    historyDays: number;
    daily: number;
  };
  profile: ProfileDTO;
  tracks: TrackDTO[];
  playlists: PlaylistDTO[];
  artists: ArtistDTO[];
  albums: AlbumDTO[];
  history: HistoryDTO[];
  historyDays: HistoryDayDTO[];
  daily: DailyDTO;
  liked: number[];
  /** 「我喜欢的音乐」自定义封面图路径（空串 = 使用默认/首曲封面） */
  likedCover?: string;
  /** 五维标签统计（语种 · 风格 · 场景 · 情感 · 主题）：统计页与画像读这一份，与 /api/tag/stats 同源 */
  tagDims: TagStatsDTO;
}

/* ---------------------------- 色相 / 渐变 ---------------------------- */

/** 与原型 echoHue 完全一致的 FNV-1a，保证同一首歌色相不变 */
export function echoHue(s: string): number {
  let x = 2166136261;
  for (let i = 0; i < s.length; i++) {
    x ^= s.charCodeAt(i);
    x = Math.imul(x, 16777619) >>> 0;
  }
  return x % 360;
}

/** 与原型 echoHsl 一致：HSL → "r,g,b" */
export function echoHsl(h: number, s: number, l: number): string {
  h = ((h % 360) + 360) % 360;
  s /= 100;
  l /= 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g] = [c, x];
  else if (h < 120) [r, g] = [x, c];
  else if (h < 180) [g, b] = [c, x];
  else if (h < 240) [g, b] = [x, c];
  else if (h < 300) [r, b] = [x, c];
  else [r, b] = [c, x];
  return [r, g, b].map((v) => Math.round((v + m) * 255)).join(',');
}

/** 与原型 echoGrad 一致：色相 → 两个暗色档 */
export function echoGrad(h: number): RgbPair {
  return [`rgb(${echoHsl(h, 22, 26)})`, `rgb(${echoHsl(h, 26, 10)})`];
}

const FALLBACK: RgbPair = ['#3a4a44', '#182320'];

/* ------------------------------ 读模型 ------------------------------ */

/**
 * 批量读取已确认无可用音源的曲目及其原因：
 *   - 仅当 tracks.local_path 为空
 *   - 且 audio_cache 存在 current RESOLVER_VERSION 下 failed_reason 非空、stream_url 为空
 *   - 且没有 current RESOLVER_VERSION 下的本地 5GB audio_blobs 缓存
 */
export function readFailedAudioMap(db: Db): Map<number, string> {
  const out = new Map<number, string>();
  try {
    const rows = db
      .prepare(
        `SELECT ac.ti AS ti, ac.failed_reason AS reason
           FROM audio_cache ac
           JOIN tracks t ON t.ti = ac.ti
           LEFT JOIN audio_blobs ab ON ab.ti = ac.ti
          WHERE ac.failed_reason IS NOT NULL AND ac.failed_reason <> ''
            AND (ac.stream_url IS NULL OR ac.stream_url = '')
            AND ac.resolver_version >= ?
            AND (t.local_path IS NULL OR t.local_path = '')
            AND (ab.ti IS NULL OR ab.resolver_version < ?)`
      )
      .all(RESOLVER_VERSION, RESOLVER_VERSION) as Array<{ ti: number; reason: string }>;
    for (const r of rows) {
      if (r.reason) out.set(Number(r.ti), String(r.reason));
    }
  } catch {
    /* 老库缺表时安全降级 */
  }
  return out;
}

function rowToTrackDto(r: Record<string, any>, locked: boolean, noAudio?: string): TrackDTO {
  const cover = ((r.cover as string) || '').trim();
  const ti = r.ti as number;
  // 空封面 / 「锁定曲目 + B 站 16:9 图」→ 交给 /api/cover/:ti 走 4 级链（在线 1:1 → ID3 → B站 → 占位）
  const cv = !cover || (locked && BILI_COVER.test(cover)) ? `/api/cover/${ti}` : cover;
  const storedLang = normalizeLanguage(r.language);
  const lang = storedLang ?? detectLanguage({ title: r.title as string, artist: r.artist as string, instrumental: !!r.is_instrumental }).lang;
  return {
    ti,
    id: (r.id as string) || '',
    t: r.title as string,
    ct: ((r.clean_title as string) || (r.title as string) || '').trim(),
    a: r.artist as string,
    ca: ((r.clean_artist as string) || (r.artist as string) || '').trim(),
    ak: artistKeyOf((r.artist as string) || ''),
    artSrc: (r.artist_src as string) || '',
    al: (r.album as string) || '',
    dur: (r.duration as number) || 200,
    cv,
    hue: (r.hue as number) || 0,
    c: echoGrad((r.hue as number) || 0),
    tags: parseJson<string[]>(r.tags_json, []),
    histOnly: !!r.hist_only,
    src: r.local_path ? `/api/local-audio/${r.ti}` : `/api/audio/${ti}`,
    locked,
    inst: Boolean(r.is_instrumental),
    lang,
    langSrc: languageSrcOf(r.language_src),
    ...(noAudio && !r.local_path ? { noAudio } : {}),
  };
}

/** 精确读单曲（O(1) 索引查询，不再为了读一首歌扫描整库 + 算全套五维统计） */
export function readTrack(db: Db, ti: number): TrackDTO | null {
  const r = db
    .prepare(
      `SELECT ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, local_path,
              is_instrumental, language, language_src, clean_title, clean_artist, artist_src
         FROM tracks WHERE ti = ?`
    )
    .get(ti) as Record<string, any> | undefined;
  if (!r) return null;
  const locked = Boolean(db.prepare(`SELECT 1 FROM source_lock WHERE ti = ? AND locked = 1`).get(ti));
  let noAudio: string | undefined;
  if (!r.local_path) {
    const ac = db
      .prepare(
        `SELECT failed_reason FROM audio_cache
          WHERE ti = ? AND failed_reason IS NOT NULL AND failed_reason <> ''
            AND (stream_url IS NULL OR stream_url = '')
            AND resolver_version >= ?`
      )
      .get(ti, RESOLVER_VERSION) as { failed_reason?: string } | undefined;
    if (ac?.failed_reason) {
      const hasBlob = Boolean(
        db.prepare(`SELECT 1 FROM audio_blobs WHERE ti = ? AND resolver_version >= ?`).get(ti, RESOLVER_VERSION)
      );
      if (!hasBlob) noAudio = ac.failed_reason;
    }
  }
  return rowToTrackDto(r, locked, noAudio);
}

export function readTracks(db: Db): TrackDTO[] {
  const rows = db
    .prepare(
      `SELECT ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, local_path,
              is_instrumental, language, language_src, clean_title, clean_artist, artist_src
         FROM tracks ORDER BY ti`
    )
    .all() as Array<Record<string, any>>;
  // 锁定集合只查一次：锁定曲目的封面走 4 级降级链（/api/cover/:ti），普通曲目沿用库里的在线封面
  const lockedTis = new Set<number>(
    (db.prepare(`SELECT ti FROM source_lock WHERE locked = 1`).all() as Array<{ ti: number }>).map((r) => r.ti)
  );
  const failedMap = readFailedAudioMap(db);
  return rows.map((r) => rowToTrackDto(r, lockedTis.has(r.ti as number), failedMap.get(r.ti as number)));
}

export function readPlaylists(db: Db, byTi?: Map<number, TrackDTO>): PlaylistDTO[] {
  const rows = db
    // 「最近播放」歌单已废弃（用户口径：不需要这张歌单，历史播放页仍在）——
    // 读模型里直接滤掉，老库里残留的行也不会再出现在侧栏
    .prepare(
      `SELECT id, title, source, description, tags_json, plays, owner, cover FROM playlists
        WHERE source <> 'history' ORDER BY sort_index, id`
    )
    .all() as Array<Record<string, any>>;
  // 一次性查出全部 playlist_tracks 在内存按 playlist_id 分组，彻底消除 N+1 查询
  const ptRows = db
    .prepare(`SELECT playlist_id, ti FROM playlist_tracks ORDER BY playlist_id, position`)
    .all() as Array<{ playlist_id: number; ti: number }>;
  const lists = new Map<number, number[]>();
  for (const pt of ptRows) {
    let arr = lists.get(pt.playlist_id);
    if (!arr) {
      arr = [];
      lists.set(pt.playlist_id, arr);
    }
    arr.push(pt.ti);
  }
  return rows.map((r, idx) => {
    const list = lists.get(r.id as number) || [];
    const first = list.length ? (byTi ? byTi.get(list[0]) : readTrack(db, list[0]) ?? undefined) : undefined;
    const custom = String(r.cover || '').trim();
    return {
      idx,
      id: r.id as number,
      name: r.title as string,
      desc: (r.description as string) || '',
      source: (r.source as string) || 'local',
      tags: parseJson<string[]>(r.tags_json, []),
      plays: (r.plays as number) || 0,
      owner: (r.owner as string) || 'Mark',
      // 原型用 trackCount 显示；这里按真实行数，重复曲目也算
      collected: `${list.length} 首`,
      list,
      cv: custom || (first ? first.cv : ''),
      ...(custom ? { customCover: true } : {}),
      c: first ? first.c : FALLBACK,
    };
  });
}

/** 精确读单张歌单（O(1) 查询，不扫整库） */
export function readPlaylist(db: Db, id: number): PlaylistDTO | null {
  const r = db
    .prepare(`SELECT id, title, source, description, tags_json, plays, owner, cover FROM playlists WHERE id = ? AND source <> 'history'`)
    .get(id) as Record<string, any> | undefined;
  if (!r) return null;
  const list = (
    db.prepare(`SELECT ti FROM playlist_tracks WHERE playlist_id = ? ORDER BY position`).all(id) as Array<{ ti: number }>
  ).map((x) => x.ti);
  const first = list.length ? readTrack(db, list[0]) : null;
  const idx = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM playlists WHERE source <> 'history'
            AND (sort_index < (SELECT sort_index FROM playlists WHERE id = ?)
                 OR (sort_index = (SELECT sort_index FROM playlists WHERE id = ?) AND id < ?))`
        )
        .get(id, id, id) as { c: number }
    )?.c || 0
  );
  const custom = String(r.cover || '').trim();
  return {
    idx,
    id: r.id as number,
    name: r.title as string,
    desc: (r.description as string) || '',
    source: (r.source as string) || 'local',
    tags: parseJson<string[]>(r.tags_json, []),
    plays: (r.plays as number) || 0,
    owner: (r.owner as string) || 'Mark',
    collected: `${list.length} 首`,
    list,
    cv: custom || (first ? first.cv : ''),
    ...(custom ? { customCover: true } : {}),
    c: first ? first.c : FALLBACK,
  };
}

export function playlistExists(db: Db, id: number): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM playlists WHERE id = ? AND source <> 'history'`).get(id));
}

/** 艺人：按曲库出现次数排序（与原型 echoArtists 一致），并带曲目下标 */
/**
 * 艺人列表：**按 `ak`（艺人分组键）聚合**，展示名取组内出现最多的原始写法。
 *
 * 之前按 `artist` 原样分组，`BIGBANG`(31 首) 和 `BIGBANG (빅뱅)`(2 首) 会成为两个艺人，
 * 统计页「最常听艺人」于是并排出现两行同一个团（用户已反馈）。
 * 现在两者归一个键，展示名选中位数最常见的那个写法（并列时取更短、更干净的）。
 */
/**
 * 艺人列表：读 `artists`（歌手表）+ `song_artists`（歌曲↔歌手关系）+ `songs`（歌曲表）——
 * 见 catalog.ts。合作曲按 artistList 拆开，每位歌手各成一行/一页（`K/DA`、`f(x)` 不拆；
 * `BIGBANG (빅뱅)` 与 `BIGBANG` 同一个 name_key → 同一位）。按曲目数倒序。
 *
 * 注意：**歌手表不是「歌手页上的歌」**——页面那列是歌曲（平台目录 / 本地 ti），
 * 这张表只存歌手实体本身，歌是通过 song_artists / songs 关联过来的。
 */
function readArtists(db: Db, tracks: TrackDTO[], byTi: Map<number, TrackDTO>): ArtistDTO[] {
  const rows = db
    .prepare(
      `SELECT a.id AS aid, a.name AS name, t.ti AS ti
         FROM artists a
         JOIN song_artists sa ON sa.artist_id = a.id
         JOIN songs s ON s.id = sa.song_id
         JOIN tracks t ON t.song_id = s.id
        ORDER BY a.id, t.ti`
    )
    .all() as unknown as Array<{ aid: number; name: string; ti: number }>;
  const map = new Map<number, { name: string; list: number[] }>();
  const order: number[] = [];
  for (const r of rows) {
    if (!byTi.get(r.ti)) continue;
    let a = map.get(r.aid);
    if (!a) {
      a = { name: r.name, list: [] };
      map.set(r.aid, a);
      order.push(r.aid);
    }
    if (!a.list.includes(r.ti)) a.list.push(r.ti);
  }
  order.sort((x, y) => map.get(y)!.list.length - map.get(x)!.list.length || (x < y ? -1 : 1));
  return order.map((aid, idx) => {
    const a = map.get(aid)!;
    const first = byTi.get(a.list[0]);
    return {
      idx,
      name: a.name,
      // 不再伪造关注/粉丝/简介：关注与粉丝由前端按真实来源展示（平台免费接口不提供粉丝数时为 0），
      // 简介走 GET /api/artist/info 从网易云取，这里留空。
      following: 0,
      fans: 0,
      intro: '',
      count: a.list.length,
      tracks: a.list,
      cv: first ? first.cv : '',
      c: first ? first.c : FALLBACK,
    };
  });
}

/** 专辑：按（专辑名, 艺人）聚合，曲目多的在前（与原型 echoAlbums 一致） */
function readAlbums(tracks: TrackDTO[], byTi: Map<number, TrackDTO>): AlbumDTO[] {
  const map = new Map<string, { name: string; artist: string; list: number[] }>();
  const order: string[] = [];
  tracks.forEach((t) => {
    if (!t.al) return;
    const key = `${t.al}\u0001${t.a}`;
    let a = map.get(key);
    if (!a) {
      a = { name: t.al, artist: t.a, list: [] };
      map.set(key, a);
      order.push(key);
    }
    a.list.push(t.ti);
  });
  order.sort((x, y) => map.get(y)!.list.length - map.get(x)!.list.length);
  return order.map((key, idx) => {
    const a = map.get(key)!;
    const first = byTi.get(a.list[0]);
    return {
      idx,
      name: a.name,
      artist: a.artist,
      // 发行时间/简介/封面不再伪造：走 GET /api/album/info 从网易云/QQ 取
      date: '',
      intro: '',
      list: a.list,
      cv: first ? first.cv : '',
      c: first ? first.c : FALLBACK,
    };
  });
}

function readHistory(db: Db, byTi: Map<number, TrackDTO>): HistoryDTO[] {
  const rows = db
    .prepare(`SELECT ti, trigger, played_at FROM play_history ORDER BY played_at DESC, id DESC`)
    .all() as Array<{ ti: number; trigger: string; played_at: string }>;
  return rows.map((r) => {
    const t = byTi.get(r.ti);
    return {
      ti: r.ti,
      t: t ? t.t : '',
      a: t ? t.a : '',
      at: r.played_at,
      trigger: r.trigger,
    };
  });
}

/** 仅查播放历史（LEFT JOIN tracks 拿曲名/艺人，不再为了 /api/history 触发整库 bootstrap） */
export function readHistorySnapshot(db: Db): { items: HistoryDTO[]; days: HistoryDayDTO[] } {
  const rows = db
    .prepare(
      `SELECT h.ti, h.trigger, h.played_at, t.title, t.artist
         FROM play_history h
         LEFT JOIN tracks t ON t.ti = h.ti
        ORDER BY h.played_at DESC, h.id DESC`
    )
    .all() as Array<{ ti: number; trigger: string; played_at: string; title: string | null; artist: string | null }>;
  const items: HistoryDTO[] = rows.map((r) => ({
    ti: r.ti,
    t: r.title || '',
    a: r.artist || '',
    at: r.played_at,
    trigger: r.trigger,
  }));
  return { items, days: historyDays(items) };
}

/**
 * 历史按日期分组，标签用「今天 / 昨天 / N 月 N 日」
 *
 * 同一首歌只保留「最近一次」播放：play_history 是逐次播放的事件流，同一首会被反复写入，
 * 直接按日分组会出现重复条目（用户已反馈）。history 已按 played_at DESC 排好序，
 * 所以按第一次出现的顺序保留即可 —— 歌曲落在它最后一次播放的那一天。
 * 原始事件流仍完整保留在 play_history / stats.history（播放次数口径不变）。
 */
function historyDays(history: HistoryDTO[]): HistoryDayDTO[] {
  const today = new Date();
  const dayKey = (s: string) => (s || '').slice(0, 10);
  const todayKey = fmtDate(today);
  const yestKey = fmtDate(new Date(today.getTime() - 86400000));
  const groups = new Map<string, number[]>();
  const order: string[] = [];
  const seen = new Set<number>();
  history.forEach((h) => {
    if (seen.has(h.ti)) return;
    seen.add(h.ti);
    const k = dayKey(h.at);
    if (!groups.has(k)) {
      groups.set(k, []);
      order.push(k);
    }
    groups.get(k)!.push(h.ti);
  });
  return order.map((k) => {
    const list = groups.get(k)!;
    let label: string;
    if (k === todayKey) label = '今天';
    else if (k === yestKey) label = '昨天';
    else {
      const [, m, d] = k.split('-');
      label = `${Number(m)} 月 ${Number(d)} 日`;
    }
    return { label, list, count: list.length };
  });
}

export function fmtDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function readDaily(db: Db): DailyDTO {
  const row = db
    .prepare(`SELECT date, mode_label, tracks_json FROM daily ORDER BY date DESC LIMIT 1`)
    .get() as { date: string; mode_label: string; tracks_json: string } | undefined;
  if (!row) return { date: fmtDate(new Date()), modeLabel: '', tracks: [] };
  return {
    date: row.date,
    modeLabel: row.mode_label || '',
    tracks: parseJson<Array<{ ti: number; why: string }>>(row.tracks_json, []),
  };
}

export function readProfile(db: Db): ProfileDTO {
  const row = db
    .prepare(`SELECT tags_json, description, top_artists_json, diversity FROM profile WHERE id = 1`)
    .get() as Record<string, any> | undefined;
  if (!row) return { tags: [], description: '', topArtists: [], diversity: 0 };
  return {
    tags: parseJson<string[]>(row.tags_json, []),
    description: (row.description as string) || '',
    topArtists: parseJson<string[]>(row.top_artists_json, []),
    diversity: (row.diversity as number) || 0,
  };
}

export function readLiked(db: Db): number[] {
  return (db.prepare(`SELECT ti FROM likes ORDER BY created_at DESC, ti DESC`).all() as Array<{ ti: number }>).map(
    (r) => r.ti
  );
}

/* --------------------------- 整包（bootstrap） --------------------------- */

/** 组装前端启动所需的整包数据（按 Map<ti> 查曲目，historyDays 只算一次） */
export function bootstrap(db: Db): BootstrapDTO {
  // 歌曲表 / 歌手表对齐（tracks 指纹没变就是一条聚合查询，变了才整表重算，见 catalog.ts）
  ensureSongCatalog(db);
  const tracks = readTracks(db);
  const byTi = new Map<number, TrackDTO>();
  for (const t of tracks) byTi.set(t.ti, t);
  const playlists = readPlaylists(db, byTi);
  const artists = readArtists(db, tracks, byTi);
  const albums = readAlbums(tracks, byTi);
  const history = readHistory(db, byTi);
  const days = historyDays(history);
  const daily = readDaily(db);
  const likedCover = ((scalar<string>(db, `SELECT value FROM meta WHERE key = 'liked_cover'`) || '') as string).trim();
  return {
    generatedAt: (scalar<string>(db, `SELECT value FROM meta WHERE key = 'importedAt'`) || '') as string,
    source: 'echosoda-data-service',
    stats: {
      tracks: tracks.length,
      playlists: playlists.length,
      artists: artists.length,
      albums: albums.length,
      history: history.length,
      historyOnly: tracks.filter((t) => t.histOnly).length,
      historyDays: days.length,
      daily: daily.tracks.length,
    },
    profile: readProfile(db),
    tracks,
    playlists,
    artists,
    albums,
    history,
    historyDays: days,
    daily,
    liked: readLiked(db),
    ...(likedCover ? { likedCover } : {}),
    tagDims: tagStats(db),
  };
}

/* ------------------------------- 搜索 ------------------------------- */

export interface SearchHit {
  tracks: number[];
  /** 艺人名 */
  artists: string[];
  /** "专辑名\u0001艺人" 复合键，交给调用方按名反查 */
  albums: string[];
  /** 歌单主键 */
  playlists: number[];
  /** true = 子串一个都没命中，这份结果是下面的近似匹配兜出来的（前端据此标注） */
  fuzzy: boolean;
  /** 近似匹配时的「你是不是想搜」候选：库里原样的写法，前端点一下就能按它再搜一次 */
  suggest: string[];
}

interface TrackRow {
  ti: number;
  title: string;
  artist: string;
  album: string;
}

interface PlaylistRow {
  id: number;
  title: string;
}

function emptyHit(): SearchHit {
  return { tracks: [], artists: [], albums: [], playlists: [], fuzzy: false, suggest: [] };
}

function trackRows(db: Db): TrackRow[] {
  return db.prepare(`SELECT ti, title, artist, album FROM tracks`).all() as unknown as TrackRow[];
}

function playlistRows(db: Db): PlaylistRow[] {
  return db.prepare(`SELECT id, title FROM playlists`).all() as unknown as PlaylistRow[];
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, '\\$&');
}

export function search(db: Db, q: string, limit = 30): SearchHit {
  // 限制查询长度防恶意超长字符串拖死 Levenshtein（O(N × len)）
  const needle = q.trim().slice(0, 120).toLowerCase();
  if (!needle) return emptyHit();
  const like = `%${escapeLike(needle)}%`;
  const tracks = (
    db
      .prepare(
        `SELECT ti FROM tracks
          WHERE lower(title) LIKE ? ESCAPE '\\' OR lower(artist) LIKE ? ESCAPE '\\' OR lower(album) LIKE ? ESCAPE '\\'
          ORDER BY (lower(title) = ?) DESC, ti LIMIT ?`
      )
      .all(like, like, like, needle, limit) as Array<{ ti: number }>
  ).map((r) => r.ti);
  const artists = (
    db
      .prepare(`SELECT DISTINCT artist FROM tracks WHERE lower(artist) LIKE ? ESCAPE '\\' ORDER BY artist LIMIT ?`)
      .all(like, limit) as Array<{ artist: string }>
  ).map((r) => r.artist);
  const albums = (
    db
      .prepare(
        `SELECT DISTINCT album, artist FROM tracks WHERE album <> '' AND lower(album) LIKE ? ESCAPE '\\' ORDER BY album LIMIT ?`
      )
      .all(like, limit) as Array<{ album: string; artist: string }>
  ).map((r) => `${r.album}\u0001${r.artist}`);
  const playlists = (
    db
      .prepare(`SELECT id FROM playlists WHERE source <> 'history' AND lower(title) LIKE ? ESCAPE '\\' ORDER BY sort_index LIMIT ?`)
      .all(like, limit) as Array<{
      id: number;
    }>
  ).map((r) => r.id);
  if (tracks.length || artists.length || albums.length || playlists.length) {
    return { tracks, artists, albums, playlists, fuzzy: false, suggest: [] };
  }
  /* SQLite 的 lower() 只折 ASCII：É／Ä／Кириллица 这类大小写差异 SQL 一条都查不到，
     所以再补一趟 JS 的 Unicode 小写子串（仍算「精确命中」，不标 fuzzy） */
  const wide = strictUnicode(db, needle, limit);
  if (wide) return wide;
  /* 还空：打错字（lemonnade / king gunu）、漏字都不该直接给「没结果」，退一步做近似匹配 */
  return fuzzySearch(db, needle, limit);
}

/** 与 SQL 那趟同语义的子串匹配，但用 JS 的 toLowerCase（Unicode 大小写折叠） */
function strictUnicode(db: Db, needle: string, limit: number): SearchHit | null {
  const rows = trackRows(db);
  const has = (v: string): boolean => !!v && v.toLowerCase().includes(needle);
  const titleHit = (r: TrackRow): boolean => has(r.title);

  const tracks = rows
    .filter((r) => titleHit(r) || has(r.artist) || has(r.album))
    .sort((a, b) => Number(titleHit(b)) - Number(titleHit(a)) || a.ti - b.ti)
    .slice(0, limit)
    .map((r) => r.ti);

  const artists: string[] = [];
  for (const r of rows) if (has(r.artist) && !artists.includes(r.artist) && artists.length < limit) artists.push(r.artist);

  const albums: string[] = [];
  for (const r of rows) {
    if (!r.album || !has(r.album)) continue;
    const key = `${r.album}\u0001${r.artist}`;
    if (!albums.includes(key) && albums.length < limit) albums.push(key);
  }

  const playlists = playlistRows(db)
    .filter((p) => p.title.toLowerCase().includes(needle))
    .slice(0, limit)
    .map((p) => p.id);

  if (!tracks.length && !artists.length && !albums.length && !playlists.length) return null;
  return { tracks, artists, albums, playlists, fuzzy: false, suggest: [] };
}

/** 近似匹配只在「净字符」上比：大小写、空格、标点、连字符都不参与 */
function fold(s: string): string {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** 经典 Levenshtein（滚动两行）。候选量级 = 整库曲目数 × 三个字段，毫秒级 */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array<number>(b.length + 1);
  let cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const t = prev;
    prev = cur;
    cur = t;
  }
  return prev[b.length];
}

/** a 的字符是否按顺序都出现在 b 里（漏字/多字但顺序没乱） */
function isSubsequence(a: string, b: string): boolean {
  let i = 0;
  for (let j = 0; j < b.length && i < a.length; j += 1) if (a[i] === b[j]) i += 1;
  return i === a.length;
}

/**
 * 近似度：编辑距离按较长一方归一化，≥ 0.7 才算近似（返回 0 表示不像）。
 * 顺序没乱的（如 lmnd → lemonade）再加 0.05，避免编辑距离低估。
 */
function nearScore(needle: string, cand: string): number {
  if (!needle || !cand) return 0;
  if (needle === cand) return 1.1;
  const sim = 1 - editDistance(needle, cand) / Math.max(needle.length, cand.length);
  if (sim < 0.7) return 0;
  return sim + (isSubsequence(needle, cand) || isSubsequence(cand, needle) ? 0.05 : 0);
}

/**
 * 近似搜索：曲名 / 歌手 / 专辑 / 歌单标题都参与打分，取最像的。
 * 命中曲目里真实出现过的歌手、专辑才算数（与严格匹配语义一致）。
 * 同时挑出「最像的那几个词」当候选（suggest），前端用它告诉用户「你是不是想搜 X」。
 */
function fuzzySearch(db: Db, needle: string, limit: number): SearchHit {
  const folded = fold(needle);
  if (folded.length < 3) return emptyHit();

  const rows = trackRows(db);
  const scored: Array<{ ti: number; score: number; len: number; field: string }> = [];
  for (const r of rows) {
    let best = 0;
    let field = '';
    for (const raw of [r.title, r.artist, r.album]) {
      if (!raw) continue;
      const s = nearScore(folded, fold(raw));
      if (s > best) {
        best = s;
        field = raw.trim();
      }
    }
    if (best > 0) scored.push({ ti: r.ti, score: best, len: fold(r.title).length || 1e6, field });
  }
  scored.sort((a, b) => b.score - a.score || a.len - b.len || a.ti - b.ti);
  const tracks = scored.slice(0, limit).map((s) => s.ti);

  const trackedTis = new Set(tracks);
  const nearRows = new Map(rows.filter((r) => trackedTis.has(r.ti)).map((r) => [r.ti, r]));
  const artists: string[] = [];
  const albums: string[] = [];
  for (const ti of tracks) {
    const r = nearRows.get(ti);
    if (!r) continue;
    if (r.artist && nearScore(folded, fold(r.artist)) > 0 && !artists.includes(r.artist)) artists.push(r.artist);
    if (r.album && nearScore(folded, fold(r.album)) > 0) {
      const key = `${r.album}\u0001${r.artist}`;
      if (!albums.includes(key)) albums.push(key);
    }
  }

  const scoredPlaylists = playlistRows(db)
    .map((p) => ({ id: p.id, title: p.title, score: nearScore(folded, fold(p.title)) }))
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score || a.id - b.id);
  const playlists = scoredPlaylists.slice(0, limit).map((p) => p.id);

  if (!tracks.length && !artists.length && !albums.length && !playlists.length) return emptyHit();

  /* 「你是不是想搜」候选：按像的程度排，词形用库里的原样写法，大小写去重 */
  const cands: Array<{ word: string; score: number }> = [
    ...scored.filter((s) => s.field).map((s) => ({ word: s.field, score: s.score })),
    ...scoredPlaylists.map((p) => ({ word: p.title.trim(), score: p.score })),
  ];
  const seen = new Set<string>();
  const suggest: string[] = [];
  for (const c of cands.sort((a, b) => b.score - a.score)) {
    const k = c.word.toLowerCase();
    if (!c.word || seen.has(k)) continue;
    seen.add(k);
    suggest.push(c.word);
    if (suggest.length >= 3) break;
  }

  return { tracks, artists, albums, playlists, fuzzy: true, suggest };
}

/* ------------------------------ 写入操作 ------------------------------ */

/**
 * 手工校正曲目元数据（曲名 / 艺人 / 专辑）——「校对结果里点开卡片直接改」走这里。
 *
 * 只动这三个展示字段 + `artist_src='user'`（之后自动校对不会再把它当脏数据改掉），
 * 顺手重算 clean_title/clean_artist、色相与语种；**不碰** local_path / source_lock / 音源。
 */
export function updateTrackMeta(
  db: Db,
  ti: number,
  patch: { title?: string; artist?: string; album?: string }
): TrackDTO | null {
  const cur = db
    .prepare(`SELECT ti, title, artist, album, is_instrumental, language, language_src FROM tracks WHERE ti = ?`)
    .get(ti) as
    | { ti: number; title: string; artist: string; album: string; is_instrumental: number; language: string; language_src: string }
    | undefined;
  if (!cur) return null;

  const title = String(patch.title ?? cur.title).trim() || cur.title;
  const artist = String(patch.artist ?? cur.artist).trim() || cur.artist;
  const album = String(patch.album ?? cur.album).trim();
  const meta = cleanMetaOf(title, artist);
  const prevSrc = languageSrcOf(cur.language_src);
  const keepLang = prevSrc !== 'auto' && !!normalizeLanguage(cur.language);
  const lang = keepLang
    ? (normalizeLanguage(cur.language) as TrackLanguage)
    : detectLanguage({ title, artist, instrumental: !!cur.is_instrumental }).lang;

  db.prepare(
    `UPDATE tracks SET title = ?, artist = ?, album = ?, clean_title = ?, clean_artist = ?, hue = ?, artist_src = 'user',
            language = ?, language_src = ? WHERE ti = ?`
  ).run(
    title,
    artist,
    album,
    meta.cleanTitle,
    meta.cleanArtist,
    echoHue(title + artist),
    lang,
    keepLang ? prevSrc : 'auto',
    ti
  );
  return readTrack(db, ti);
}

export function likeTrack(db: Db, ti: number): void {
  db.prepare(`INSERT OR IGNORE INTO likes (ti) VALUES (?)`).run(ti);
}

export function unlikeTrack(db: Db, ti: number): void {
  db.prepare(`DELETE FROM likes WHERE ti = ?`).run(ti);
}

export function pushHistory(db: Db, ti: number, trigger = 'ai_recommended'): void {
  const now = nowLocal();
  const safeTrigger = trigger === 'user_initiated' || trigger === 'ai_dj' ? trigger : 'ai_recommended';
  tx(db, () => {
    db.prepare(`INSERT INTO play_history (ti, trigger, played_at) VALUES (?, ?, ?)`).run(ti, safeTrigger, now);
    // 历史是逐次事件流，写一条清一次尾巴：只保留最近 500 条，防止库文件膨胀
    db.exec(`DELETE FROM play_history WHERE id NOT IN (SELECT id FROM play_history ORDER BY id DESC LIMIT 500)`);
  });
}

export function clearHistory(db: Db): void {
  db.exec('DELETE FROM play_history');
}

/**
 * 出厂重置（设置页「清空用户数据」）：库里所有用户/内容数据清成全空。
 * 清 tracks / playlists（含 origin / removals）/ likes / play_history / daily / profile /
 * source_lock / local_index / audio_cache / audio_blobs / track_tags / track_calibration / meta。
 */
export function factoryReset(db: Db): void {
  tx(db, () => {
    db.exec(`
      DELETE FROM playlist_tracks; DELETE FROM playlists; DELETE FROM playlist_origin; DELETE FROM playlist_removals;
      DELETE FROM tracks; DELETE FROM likes; DELETE FROM play_history; DELETE FROM daily; DELETE FROM profile;
      DELETE FROM source_lock; DELETE FROM local_index; DELETE FROM audio_cache; DELETE FROM audio_blobs;
      DELETE FROM track_tags; DELETE FROM track_calibration; DELETE FROM meta; DELETE FROM sqlite_sequence;
      DELETE FROM song_artists; DELETE FROM songs; DELETE FROM artists;
    `);
    try {
      db.exec(`DELETE FROM mode_mixes;`);
    } catch {
      /* 老库还没有 mode_mixes 表时跳过 */
    }
    try {
      db.exec(`DELETE FROM ai_messages; DELETE FROM ai_threads;`);
    } catch {
      /* AI DJ 表尚未按需初始化时跳过 */
    }
  });
}

/**
 * 「最近播放」歌单已废弃（用户口径：不需要这张歌单；历史播放页直接读 play_history）。
 * 这里负责把老库里残留的那一行连同它的曲目一起清掉，启动时调一次即可。
 */
export function dropHistoryPlaylist(db: Db): void {
  const rows = db.prepare(`SELECT id FROM playlists WHERE source = 'history'`).all() as Array<{ id: number }>;
  if (!rows.length) return;
  tx(db, () => {
    for (const r of rows) {
      db.prepare(`DELETE FROM playlist_tracks WHERE playlist_id = ?`).run(r.id);
      db.prepare(`DELETE FROM playlists WHERE id = ?`).run(r.id);
    }
  });
}

export function createPlaylist(db: Db, title: string, description = ''): number {
  const maxSort = (scalar<number>(db, `SELECT COALESCE(MAX(sort_index), 0) FROM playlists`) || 0) as number;
  const info = db
    .prepare(`INSERT INTO playlists (title, source, description, sort_index) VALUES (?, 'local', ?, ?)`)
    .run(title, description, maxSort + 1);
  return Number(info.lastInsertRowid);
}

export function updatePlaylist(
  db: Db,
  id: number,
  patch: { title?: string; description?: string; tags?: string[] }
): void {
  const cur = db.prepare(`SELECT title, description, tags_json FROM playlists WHERE id = ?`).get(id) as
    | { title: string; description: string; tags_json: string }
    | undefined;
  if (!cur) throw new Error('playlist not found');
  db.prepare(`UPDATE playlists SET title = ?, description = ?, tags_json = ?, updated_at = datetime('now','localtime') WHERE id = ?`).run(
    patch.title ?? cur.title,
    patch.description ?? cur.description,
    patch.tags ? JSON.stringify(patch.tags) : cur.tags_json,
    id
  );
}

export function setPlaylistCover(db: Db, id: number, cover: string): void {
  const info = db
    .prepare(`UPDATE playlists SET cover = ?, updated_at = datetime('now','localtime') WHERE id = ?`)
    .run(cover, id);
  if (!info.changes) throw new Error('playlist not found');
}

export function readLikedCover(db: Db): string {
  return ((scalar<string>(db, `SELECT value FROM meta WHERE key = 'liked_cover'`) || '') as string).trim();
}

export function setLikedCover(db: Db, cover: string): void {
  if (!cover) {
    db.prepare(`DELETE FROM meta WHERE key = 'liked_cover'`).run();
    return;
  }
  db.prepare(`INSERT INTO meta (key, value) VALUES ('liked_cover', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(cover);
}

export function deletePlaylist(db: Db, id: number): void {
  tx(db, () => {
    db.prepare(`DELETE FROM playlist_origin WHERE playlist_id = ?`).run(id);
    db.prepare(`DELETE FROM playlist_removals WHERE playlist_id = ?`).run(id);
    db.prepare(`DELETE FROM playlists WHERE id = ?`).run(id);
  });
}

export function addTrackToPlaylist(db: Db, id: number, ti: number): number {
  return tx(db, () => {
    const max = (scalar<number>(db, `SELECT COALESCE(MAX(position), -1) FROM playlist_tracks WHERE playlist_id = ?`, [id]) ??
      -1) as number;
    db.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, ?, ?)`).run(id, max + 1, ti);
    db.prepare(`UPDATE playlists SET updated_at = datetime('now','localtime') WHERE id = ?`).run(id);
    return max + 1;
  });
}

/** 从歌单里删掉某个位置上的曲目（整段包进事务，防中途崩溃清空歌单） */
export function removeTrackAt(db: Db, id: number, position: number): void {
  tx(db, () => {
    db.prepare(`DELETE FROM playlist_tracks WHERE playlist_id = ? AND position = ?`).run(id, position);
    // 重排位置，保持连续
    const rows = db.prepare(`SELECT ti FROM playlist_tracks WHERE playlist_id = ? ORDER BY position`).all(id) as Array<{
      ti: number;
    }>;
    db.prepare(`DELETE FROM playlist_tracks WHERE playlist_id = ?`).run(id);
    const ins = db.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, ?, ?)`);
    rows.forEach((r, i) => ins.run(id, i, r.ti));
    db.prepare(`UPDATE playlists SET updated_at = datetime('now','localtime') WHERE id = ?`).run(id);
  });
}

/** 整表重排（拖拽/批量删除用） */
export function reorderPlaylist(db: Db, id: number, list: number[]): void {
  tx(db, () => {
    db.prepare(`DELETE FROM playlist_tracks WHERE playlist_id = ?`).run(id);
    const ins = db.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, ?, ?)`);
    list.forEach((ti, i) => ins.run(id, i, ti));
    db.prepare(`UPDATE playlists SET updated_at = datetime('now','localtime') WHERE id = ?`).run(id);
  });
}

export function nowLocal(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/* ---------------------------- 音源缓存 ---------------------------- */

/** 音源解析只需要这几个字段，别为了它去 build 整包 */
export function trackForAudio(
  db: Db,
  ti: number
): { ti: number; id: string; t: string; a: string; dur: number; inst: boolean; lang: string } | undefined {
  const r = db
    .prepare(`SELECT ti, id, title, artist, duration, is_instrumental, language FROM tracks WHERE ti = ?`)
    .get(ti) as
    | { ti: number; id: string; title: string; artist: string; duration: number; is_instrumental: number; language: string | null }
    | undefined;
  if (!r) return undefined;
  return {
    ti: r.ti,
    id: r.id || '',
    t: r.title,
    a: r.artist,
    dur: r.duration || 0,
    // 规格书 v2：纯伴奏曲目要放行伴奏候选，普通曲目要硬剔除伴奏
    inst: Boolean(r.is_instrumental),
    lang: r.language || '',
  };
}

/**
 * 解析规则版本：改了匹配 / 剔除规则就 +1，旧规则缓存的直链自动作废（规格书 v2 2.3）。
 * v3：补上「オルゴール / ピアノ / originally performed」等翻奏印记 + 片假名艺人名的核实缺口，
 *     凡是 v2 规则解析出来的直链（可能已经是八音盒 / 器乐翻奏）一律当脏缓存重解析。
 * v4：韩文器乐印记（오르골 / 노래방 / 반주）、平台别名参与剔除、国内源时长容差 8s→3s、
 *     网易云 `pureMusic` 纯音乐权威闸门 —— 上一版解析结果同样要重算。
 * v5：归一口径改为保留假名 / 谚文（此前纯假名、纯谚文曲名归一成空串，五档全部零候选）、
 *     候选只认主艺人、汉字名↔谚文名以外的跨脚本一律按不符、多艺人拼盘按翻唱处理。
 * v6：中文二创词（重混 / 混音 / 改编 / 重置 / 翻奏）进负面词表（B 站 `[重混]` 这类标题）。
 * v7：旧 bvid 线索也纳入版本闸门（此前规则升版后仍拿旧 bvid 直接复用，等于绕过新规则）。
 * v8：B 站查询词洗标点（`!` `?` `:` 会让 B 站搜索 0 结果，见《WHERE IS MY HUSBAND!》）。
 * v9：顺位表新增 qq 档（网易云拿不到可播直链就立刻换 QQ 搜一次）。
 * v10：艺人分隔口径（f(x) 不再被切成 `f(`）+ 打歌舞台 / 练习室 / 翻跳 / 音译 / AI 换声重制
 *      这批「不是原唱母带」的印记改为硬剔除 —— v9 解析出来的直链可能正是这些版本，一律作废重解析。
 * v11：国内平台的「纯音乐 / 晚会节目现场」也纳入剔除（「4 Walls (2016尖叫爱奇艺之夜)」专辑为空、
 *      时长与原唱同分，v10 会把它当母带），并给「有专辑」的同分候选 +1。
 * v12：B 站查询词里的艺人保留括号（`4 Walls f` → `4 Walls f(x)`，否则官方 MV 都搜不到）+
 *      「demo / 小样」纳入非原版剔除。
 * v13：8D环绕 / 鼓点环绕 / 4K 重构 / 录音棚大声听 一并剔除（同分顶掉母带的那批）。
 * v14：短曲名（归一后 < 4 字符）只靠包含关系会撞同人曲（「Chu~♡」→「Chu♡Chu♡Chu」），
 *      没有艺人证据就不认。
 * v15：and 不再算合作分隔符（RICK AND MORTY → 原先被切成 RICK）。
 * v16：深度体检修复——补齐 AI/乐谱/器乐/编舞/巡演/二创硬剔除、UP 主与竞争方括号过滤、
 *      B 站无艺人字段严控与双语别名匹配、Wave0 防 B 站抢跑窗口 700ms、B 站 SSR 兜底与咪咕收紧。
 * v17：将架子鼓/演奏/独奏/指弹/弹唱/翻弹纳入非原版硬剔除（曲名自身带该词仍例外放行）。
 */
export const RESOLVER_VERSION = 17;

export interface AudioCacheRow {
  ti: number;
  bvid: string | null;
  cid: number | null;
  stream_url: string | null;
  quality: string | null;
  expires_at: string | null;
  failed_reason: string | null;
  source: string | null;
  source_id: string | null;
  resolver_version: number;
  updated_at: string;
}

export function readAudioCache(db: Db, ti: number): AudioCacheRow | undefined {
  return db.prepare(`SELECT * FROM audio_cache WHERE ti = ?`).get(ti) as AudioCacheRow | undefined;
}

export function writeAudioCache(
  db: Db,
  row: {
    ti: number;
    bvid?: string | null;
    cid?: number | null;
    streamUrl?: string | null;
    quality?: string | null;
    expiresAt?: string | null;
    failedReason?: string | null;
    source?: string | null;
    sourceId?: string | null;
  }
): void {
  db.prepare(
    `INSERT INTO audio_cache (ti, bvid, cid, stream_url, quality, expires_at, failed_reason, source, source_id, resolver_version, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ti) DO UPDATE SET
       bvid = CASE WHEN excluded.failed_reason IS NOT NULL AND excluded.bvid IS NULL THEN audio_cache.bvid ELSE excluded.bvid END,
       cid = CASE WHEN excluded.failed_reason IS NOT NULL AND excluded.cid IS NULL THEN audio_cache.cid ELSE excluded.cid END,
       stream_url = excluded.stream_url,
       quality = excluded.quality,
       expires_at = excluded.expires_at,
       failed_reason = excluded.failed_reason,
       source = CASE WHEN excluded.failed_reason IS NOT NULL AND excluded.source IS NULL THEN audio_cache.source ELSE excluded.source END,
       source_id = CASE WHEN excluded.failed_reason IS NOT NULL AND excluded.source_id IS NULL THEN audio_cache.source_id ELSE excluded.source_id END,
       resolver_version = excluded.resolver_version,
       updated_at = excluded.updated_at`
  ).run(
    row.ti,
    row.bvid ?? null,
    row.cid ?? null,
    row.streamUrl ?? null,
    row.quality ?? null,
    row.expiresAt ?? null,
    row.failedReason ?? null,
    row.source ?? null,
    row.sourceId ?? null,
    RESOLVER_VERSION,
    nowLocal()
  );
}

/** 解析失败后隔多久再试（规则升版后旧失败记录立刻失效，不等 6 小时） */
export function failureFresh(row: AudioCacheRow | undefined): boolean {
  if (!row?.failed_reason) return false;
  if (Number(row.resolver_version || 0) < RESOLVER_VERSION) return false;
  const t = Date.parse(row.updated_at.replace(' ', 'T'));
  return Number.isFinite(t) && Date.now() - t < 6 * 3600 * 1000;
}
