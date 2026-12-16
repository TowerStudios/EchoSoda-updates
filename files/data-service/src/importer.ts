/**
 * 导入器：把「数据」搬进来，但不搬「文件」。
 *
 * 两种来源，互不依赖：
 *   1) --seed（默认）  data-service/seed/library.json —— 随项目自带的快照，离线可用
 *   2) --echoradio     直连本机 EchoRadio 的 SQLite（只读打开），把库内容读出来写进自己的库
 *                      这里只共享「数据」，运行时不引用 EchoRadio 的任何代码/文件路径
 *
 * 用法：
 *   node src/importer.ts --seed
 *   node src/importer.ts --echoradio
 *   node src/importer.ts --echoradio --from D:\EchoRadio\backend\data\state.db
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { PKG_ROOT, dbPath, openDb, tx, type Db } from './db.ts';
import { backupBeforeReset } from './backup.ts';
import { echoHue, fmtDate, nowLocal } from './repo.ts';

interface SeedTrack {
  t: string;
  a: string;
  al?: string;
  dur?: number;
  id?: string;
  cv?: string;
  tags?: string[];
  histOnly?: boolean;
}
interface SeedPlaylist {
  title: string;
  source?: string;
  tags?: string[];
  trackCount?: number;
  desc?: string;
  list: number[];
  plays?: number;
}
interface SeedHistory {
  t: string;
  a: string;
  at: string;
  trigger?: string;
  ti: number;
}
interface SeedData {
  generatedAt?: string;
  profile?: { tags?: string[]; description?: string; topArtists?: string[]; diversity?: number };
  tracks: SeedTrack[];
  playlists: SeedPlaylist[];
  history: SeedHistory[];
  daily?: { date: string; modeLabel: string; tracks: Array<{ ti: number; why: string }> };
  liked?: number[];
}

/* ------------------------------ 公共写入 ------------------------------ */

function wipe(db: Db): void {
  db.exec(`
    DELETE FROM playlist_tracks; DELETE FROM playlists; DELETE FROM playlist_origin; DELETE FROM playlist_removals;
    DELETE FROM tracks; DELETE FROM likes; DELETE FROM play_history; DELETE FROM daily; DELETE FROM profile;
    DELETE FROM source_lock; DELETE FROM audio_cache; DELETE FROM audio_blobs;
    DELETE FROM track_tags; DELETE FROM track_calibration;
    DELETE FROM mode_mixes;
    DELETE FROM sqlite_sequence WHERE name IN ('playlists','play_history');
  `);
}

function insertTracks(
  db: Db,
  tracks: Array<{
    ti: number;
    id?: string;
    t: string;
    a: string;
    al?: string;
    dur?: number;
    cv?: string;
    tags?: string[];
    histOnly?: boolean;
    stream?: string | null;
  }>
): void {
  const ins = db.prepare(
    `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, artist_src)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'seed')`
  );
  tracks.forEach((t) => {
    ins.run(
      t.ti,
      t.id || '',
      t.t,
      t.a,
      t.al || '',
      t.dur || 200,
      t.cv || '',
      echoHue(t.t + t.a),
      JSON.stringify(t.tags || []),
      t.histOnly ? 1 : 0,
      t.stream ?? null
    );
  });
}

function insertPlaylists(
  db: Db,
  playlists: Array<{ title: string; source?: string; desc?: string; tags?: string[]; plays?: number; list: number[] }>
): void {
  const insPl = db.prepare(
    `INSERT INTO playlists (title, source, description, tags_json, plays, owner, sort_index)
     VALUES (?, ?, ?, ?, ?, 'Mark', ?)`
  );
  const insTr = db.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, ?, ?)`);
  playlists.forEach((p, i) => {
    const info = insPl.run(p.title, p.source || 'local', p.desc || '', JSON.stringify(p.tags || []), p.plays || 0, i);
    const pid = Number(info.lastInsertRowid);
    p.list.forEach((ti, pos) => insTr.run(pid, pos, ti));
  });
}

function insertHistory(db: Db, rows: Array<{ ti: number; at: string; trigger?: string }>): void {
  const ins = db.prepare(`INSERT INTO play_history (ti, trigger, played_at) VALUES (?, ?, ?)`);
  rows.forEach((h) => ins.run(h.ti, h.trigger === 'user_initiated' ? 'user_initiated' : 'ai_recommended', h.at));
}

function insertLikes(db: Db, list: number[]): void {
  const ins = db.prepare(`INSERT OR IGNORE INTO likes (ti, created_at) VALUES (?, ?)`);
  const now = nowLocal();
  list.forEach((ti) => ins.run(ti, now));
}

/* ------------------------------ 来源 1：seed ------------------------------ */

export function importSeed(db: Db, file = resolve(PKG_ROOT, 'seed', 'library.json')): void {
  if (!existsSync(file)) throw new Error(`seed 文件不存在: ${file}`);
  const data = JSON.parse(readFileSync(file, 'utf8')) as SeedData;
  tx(db, () => {
    wipe(db);
    insertTracks(
      db,
      data.tracks.map((t, i) => ({
        ti: i,
        id: t.id,
        t: t.t,
        a: t.a,
        al: t.al,
        dur: t.dur,
        cv: t.cv,
        tags: t.tags,
        histOnly: t.histOnly,
      }))
    );
    insertPlaylists(
      db,
      data.playlists.map((p) => ({ title: p.title, source: p.source, desc: p.desc, tags: p.tags, plays: p.plays, list: p.list }))
    );
    insertHistory(
      db,
      data.history.map((h) => ({ ti: h.ti, at: h.at, trigger: h.trigger }))
    );
    insertLikes(db, data.liked || []);
    const d = data.daily;
    db.prepare(`INSERT OR REPLACE INTO daily (date, mode_label, tracks_json) VALUES (?, ?, ?)`).run(
      d?.date || fmtDate(new Date()),
      d?.modeLabel || '',
      JSON.stringify(d?.tracks || [])
    );
    db.prepare(
      `INSERT OR REPLACE INTO profile (id, tags_json, description, top_artists_json, diversity) VALUES (1, ?, ?, ?, ?)`
    ).run(
      JSON.stringify(data.profile?.tags || []),
      data.profile?.description || '',
      JSON.stringify(data.profile?.topArtists || []),
      data.profile?.diversity || 0
    );
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('importedAt', ?)`).run(data.generatedAt || nowLocal());
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('importSource', ?)`).run('seed/library.json');
  });
}

/* --------------------------- 来源 2：EchoRadio 库 --------------------------- */

export interface EchoRadioImportResult {
  tracks: number;
  playlists: number;
  history: number;
  liked: number;
  historyOnly: number;
}

/**
 * 只读打开 EchoRadio 的 state.db，把数据读出来重建本服务的库。
 * 不写回、不引用其代码；路径仅作为本次导入的输入参数。
 */
export function importEchoRadio(db: Db, stateDbPath: string): EchoRadioImportResult {
  if (!existsSync(stateDbPath)) throw new Error(`EchoRadio 库不存在: ${stateDbPath}`);
  const src = new DatabaseSync(stateDbPath, { readOnly: true });

  const impPls = src
    .prepare(`SELECT id, source, title, cover_url, tags_json FROM imported_playlists ORDER BY id`)
    .all() as Array<{ id: number; source: string; title: string; cover_url: string | null; tags_json: string | null }>;

  const impTracksByPl = new Map<number, Array<Record<string, any>>>();
  for (const pl of impPls) {
    impTracksByPl.set(
      pl.id,
      src
        .prepare(`SELECT track_id, title, artist, album, cover_url, duration_ms, tags_json, bvid FROM imported_playlist_tracks WHERE playlist_id = ? ORDER BY id`)
        .all(pl.id) as Array<Record<string, any>>
    );
  }

  const historyRows = src
    .prepare(`SELECT track_id, track_name, artist, cover_url, played_at, trigger FROM play_history ORDER BY played_at DESC, id DESC`)
    .all() as Array<Record<string, any>>;

  const streams = new Map<string, string>();
  try {
    const nowIso = new Date().toISOString();
    (src
      .prepare(`SELECT title, artist, stream_url FROM track_resolution_cache WHERE stream_url IS NOT NULL AND stream_expires_at > ?`)
      .all(nowIso) as Array<{ title: string; artist: string; stream_url: string }>).forEach((r) => {
      streams.set(`${r.title}\u0001${r.artist}`.toLowerCase(), r.stream_url);
    });
  } catch {
    /* 缓存表可能不存在或不兼容，忽略 */
  }

  const keyOf = (t: string, a: string) => `${(t || '').trim().toLowerCase()}\u0001${(a || '').trim().toLowerCase()}`;

  const tracks: Array<{
    ti: number;
    id?: string;
    t: string;
    a: string;
    al?: string;
    dur?: number;
    cv?: string;
    tags?: string[];
    histOnly?: boolean;
    stream?: string | null;
  }> = [];
  const tiByKey = new Map<string, number>();
  const playlists: Array<{ title: string; source?: string; desc?: string; tags?: string[]; list: number[] }> = [];

  for (const pl of impPls) {
    const rows = impTracksByPl.get(pl.id) || [];
    const list: number[] = [];
    for (const r of rows) {
      const key = keyOf(r.title, r.artist);
      let ti = tiByKey.get(key);
      if (ti === undefined) {
        ti = tracks.length;
        tiByKey.set(key, ti);
        tracks.push({
          ti,
          id: r.bvid ? `bili_${r.bvid}` : r.track_id || '',
          t: r.title || '未知曲目',
          a: r.artist || '未知艺人',
          al: r.album || '',
          dur: Math.round((r.duration_ms || 200000) / 1000),
          cv: r.cover_url || '',
          tags: safeJson<string[]>(r.tags_json, []),
          stream: streams.get(key) ?? null,
        });
      }
      list.push(ti);
    }
    playlists.push({
      title: pl.title,
      source: pl.source || 'netease',
      desc: `来自 ${pl.source === 'bilibili_fav' ? 'B 站收藏夹' : '网易云音乐'} · 导入于 ${fmtDate(new Date())}`,
      tags: safeJson<string[]>(pl.tags_json, []),
      list,
    });
  }

  // 历史里出现、但曲库里没有的曲子 → 追加为 histOnly 曲目
  const history: Array<{ ti: number; at: string; trigger?: string }> = [];
  let historyOnly = 0;
  for (const h of historyRows) {
    const key = keyOf(h.track_name, h.artist);
    let ti = tiByKey.get(key);
    if (ti === undefined) {
      ti = tracks.length;
      tiByKey.set(key, ti);
      historyOnly++;
      tracks.push({
        ti,
        id: h.track_id || '',
        t: h.track_name || '未知曲目',
        a: h.artist || '未知艺人',
        al: '',
        dur: 0,
        cv: h.cover_url || '',
        histOnly: true,
        stream: streams.get(key) ?? null,
      });
    }
    history.push({ ti, at: h.played_at, trigger: h.trigger });
  }

  // 历史去重（「最近播放」歌单已废弃，这里只留去重后的列表给「喜欢」兜底用）
  const seen = new Set<number>();
  const recent: number[] = [];
  history.forEach((h) => {
    if (seen.has(h.ti)) return;
    seen.add(h.ti);
    recent.push(h.ti);
  });

  // 画像：标签取画单标签词频，最常听艺人取历史词频
  const tagCount = new Map<string, number>();
  playlists.forEach((p) => (p.tags || []).forEach((t) => tagCount.set(t, (tagCount.get(t) || 0) + 1)));
  const tags = [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map((x) => x[0]);
  const artistCount = new Map<string, number>();
  history.forEach((h) => {
    const name = tracks[h.ti].a;
    artistCount.set(name, (artistCount.get(name) || 0) + 1);
  });
  const topArtists = [...artistCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => x[0]);
  const diversity = tracks.length ? Math.round((new Set(tracks.map((t) => t.a)).size / tracks.length) * 100) : 0;
  const description = `导入了 ${tracks.length} 首歌，偏好标签：${tags.slice(0, 4).join('、') || '—'}；常听艺人：${topArtists.join('、') || '—'}`;

  // 每日推荐：没有原始计划就按画像挑（同艺人最多 2 首），保证发现页不为空
  const daily: Array<{ ti: number; why: string }> = [];
  const perArtist = new Map<string, number>();
  for (const t of tracks) {
    if (t.histOnly) continue;
    const used = perArtist.get(t.a) || 0;
    if (used >= 2) continue;
    perArtist.set(t.a, used + 1);
    daily.push({ ti: t.ti, why: `曲库偏爱 · 契合「${tags[0] || '本机曲库'}」` });
    if (daily.length >= 15) break;
  }

  tx(db, () => {
    wipe(db);
    insertTracks(db, tracks);
    insertPlaylists(db, playlists);
    insertHistory(db, history);
    insertLikes(db, recent);
    db.prepare(`INSERT OR REPLACE INTO daily (date, mode_label, tracks_json) VALUES (?, ?, ?)`).run(
      fmtDate(new Date()),
      `基于「${tags.slice(0, 3).join(' · ') || '本机曲库'}」画像定制`,
      JSON.stringify(daily)
    );
    db.prepare(
      `INSERT OR REPLACE INTO profile (id, tags_json, description, top_artists_json, diversity) VALUES (1, ?, ?, ?, ?)`
    ).run(JSON.stringify(tags), description, JSON.stringify(topArtists), diversity);
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('importedAt', ?)`).run(nowLocal());
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('importSource', ?)`).run(stateDbPath);
  });
  src.close();

  return { tracks: tracks.length, playlists: playlists.length, history: history.length, liked: recent.length, historyOnly };
}

function safeJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/* -------------------------------- CLI -------------------------------- */

const DEFAULT_STATE_DB = 'D:\\EchoRadio\\backend\\data\\state.db';

function main(): void {
  const argv = process.argv.slice(2);
  const fromIdx = argv.indexOf('--from');
  const db = openDb();
  let mode: 'seed' | 'echoradio' = 'seed';
  if (argv.includes('--echoradio')) mode = 'echoradio';
  else if (argv.includes('--seed')) mode = 'seed';

  /**
   * 破坏性操作闸门（2026-12-13 事故修复）：
   * importSeed / importEchoRadio 一进来就 `wipe()`（DELETE 掉 tracks / playlists / likes /
   * play_history / daily / profile），而 `tools/dev.mjs`（= `pnpm run dev`）以前每次启动
   * 都会跑一次 `importer.ts --seed` —— 结果就是「启动一次 = 清空一次」：用户前一天校对过的
   * 曲库（艺人/专辑/封面/语种/calibrated 标记）连同播放历史、红心一起被随项目自带的快照覆盖。
   * 现在：库里已有曲目时必须有显式 `--force` 才重灌，且重灌前先做一份现场备份。
   */
  const existing = Number((db.prepare(`SELECT COUNT(*) AS n FROM tracks`).get() as { n: number }).n ?? 0);
  const force = argv.includes('--force');
  if (existing > 0 && !force) {
    console.log(
      `[importer] 库里已有 ${existing} 首曲目，**跳过导入**（重灌会清空曲库/红心/历史；确认要清就加 --force）→`,
      dbPath()
    );
    db.close();
    return;
  }
  if (existing > 0) {
    const b = backupBeforeReset(db, `importer-${mode}`);
    console.log(`[importer] ${mode} 重灌前已备份 ${existing} 首的现场 →`, b.dir);
  }

  if (mode === 'seed') {
    importSeed(db);
    console.log('[importer] seed 导入完成 →', dbPath());
  } else {
    const path = fromIdx >= 0 ? argv[fromIdx + 1] : process.env.ECHORADIO_STATE_DB || DEFAULT_STATE_DB;
    const out = importEchoRadio(db, path);
    console.log('[importer] EchoRadio 数据导入完成 →', dbPath());
    console.log('[importer] 曲目', out.tracks, '/ 歌单', out.playlists, '/ 历史', out.history, '/ 喜欢', out.liked, '/ 历史独有', out.historyOnly);
  }
  db.close();
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('importer.ts')) {
  main();
}
