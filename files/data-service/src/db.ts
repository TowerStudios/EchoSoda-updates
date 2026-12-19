/**
 * 数据库层：node:sqlite（Node 内置，零原生编译依赖）+ 结构初始化。
 * 库文件默认 data-service/data/library.db，可用 ECHOSODA_DB 覆盖。
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanMetaOf } from './clean.ts';

const here = dirname(fileURLToPath(import.meta.url));

/** data-service 根目录 */
export const PKG_ROOT = resolve(here, '..');

/** 默认库文件路径 */
export function dbPath(): string {
  return process.env.ECHOSODA_DB
    ? resolve(process.env.ECHOSODA_DB)
    : resolve(PKG_ROOT, 'data', 'library.db');
}

export type Db = DatabaseSync;

/**
 * 老库升级：schema.sql 用的是 CREATE TABLE IF NOT EXISTS，已经存在的表不会跟着改，
 * 所以新加的列要在这里逐个补（只加列，不动已有数据）。
 */
function migrate(db: Db): void {
  const cols = (db.prepare(`PRAGMA table_info(tracks)`).all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols.includes('local_path')) db.exec(`ALTER TABLE tracks ADD COLUMN local_path TEXT`);
  if (!cols.includes('clean_title')) db.exec(`ALTER TABLE tracks ADD COLUMN clean_title TEXT NOT NULL DEFAULT ''`);
  if (!cols.includes('clean_artist')) db.exec(`ALTER TABLE tracks ADD COLUMN clean_artist TEXT NOT NULL DEFAULT ''`);
  if (!cols.includes('is_instrumental')) db.exec(`ALTER TABLE tracks ADD COLUMN is_instrumental INTEGER NOT NULL DEFAULT 0`);
  // 曲目语种（langdet.ts 判定）：老库补列后再由 server 启动时的 backfillLanguage 填值
  if (!cols.includes('language')) db.exec(`ALTER TABLE tracks ADD COLUMN language TEXT NOT NULL DEFAULT ''`);
  if (!cols.includes('language_src')) db.exec(`ALTER TABLE tracks ADD COLUMN language_src TEXT NOT NULL DEFAULT ''`);
  // B 站收藏夹导入：title/artist 洗成「曲名 / 艺人」，原始投稿标题留在 raw_title（可追溯、可重洗）
  if (!cols.includes('raw_title')) db.exec(`ALTER TABLE tracks ADD COLUMN raw_title TEXT NOT NULL DEFAULT ''`);
  // 艺人字段的可信度来源（title / uploader / unknown / platform / seed）：校对据此决定要不要把艺人塞进搜索词
  if (!cols.includes('artist_src')) db.exec(`ALTER TABLE tracks ADD COLUMN artist_src TEXT NOT NULL DEFAULT ''`);
  // 歌曲表（songs）主键：同一首歌的多次导入 → 同一个 song_id（去重靠它，见 catalog.ts）
  if (!cols.includes('song_id')) db.exec(`ALTER TABLE tracks ADD COLUMN song_id INTEGER`);
  const ac = (db.prepare(`PRAGMA table_info(audio_cache)`).all() as Array<{ name: string }>).map((c) => c.name);
  if (!ac.includes('source')) db.exec(`ALTER TABLE audio_cache ADD COLUMN source TEXT`);
  if (!ac.includes('source_id')) db.exec(`ALTER TABLE audio_cache ADD COLUMN source_id TEXT`);
  if (!ac.includes('resolver_version')) db.exec(`ALTER TABLE audio_cache ADD COLUMN resolver_version INTEGER NOT NULL DEFAULT 0`);
  // 5GB 音频缓存池的规则版本：规则升版后旧音频体作废（v3 起 audio_blobs 也带版本位）
  const ab = (db.prepare(`PRAGMA table_info(audio_blobs)`).all() as Array<{ name: string }>).map((c) => c.name);
  if (ab.length && !ab.includes('resolver_version')) db.exec(`ALTER TABLE audio_blobs ADD COLUMN resolver_version INTEGER NOT NULL DEFAULT 0`);
  // 本地索引的归一列（P0 本地命中用）
  const li = (db.prepare(`PRAGMA table_info(local_index)`).all() as Array<{ name: string }>).map((c) => c.name);
  if (!li.includes('norm_title')) db.exec(`ALTER TABLE local_index ADD COLUMN norm_title TEXT NOT NULL DEFAULT ''`);
  if (!li.includes('norm_artist')) db.exec(`ALTER TABLE local_index ADD COLUMN norm_artist TEXT NOT NULL DEFAULT ''`);
  // 自定义歌单封面图（允许用户为任何歌单上传封面）
  const plCols = (db.prepare(`PRAGMA table_info(playlists)`).all() as Array<{ name: string }>).map((c) => c.name);
  if (!plCols.includes('cover')) db.exec(`ALTER TABLE playlists ADD COLUMN cover TEXT NOT NULL DEFAULT ''`);
  // 新列建完才能建索引（老库升级时 schema.sql 阶段还没有这两列）
  const idxSql = [
    `CREATE INDEX IF NOT EXISTS idx_tracks_clean ON tracks(clean_title, clean_artist)`,
    `CREATE INDEX IF NOT EXISTS idx_tracks_id ON tracks(id)`,
    `CREATE INDEX IF NOT EXISTS idx_tracks_local_path ON tracks(local_path)`,
    `CREATE INDEX IF NOT EXISTS idx_play_history_ti ON play_history(ti)`,
    `CREATE INDEX IF NOT EXISTS idx_playlist_removals_ext ON playlist_removals(playlist_id, ext_id)`,
    `CREATE INDEX IF NOT EXISTS idx_local_index_norm ON local_index(norm_title, norm_artist)`,
    `CREATE INDEX IF NOT EXISTS idx_tracks_song ON tracks(song_id)`,
  ];
  for (const sql of idxSql) {
    try {
      db.exec(sql);
    } catch {
      /* 索引失败不影响功能，只是匹配慢一点 */
    }
  }
  backfillClean(db);
  // 清洗元数据口径升版：clean_* 完全由 title/artist 派生，整表重算幂等，
  // 只靠 meta 里的版本标记保证一辈子只跑一次。
  // clean_meta_v2：修 primaryArtist 把 f(x) 切成 `f(`、K/DA 切成 `K` 的历史脏值
  // （脏值会直接显示在列表「歌手」列，也会把 B 站搜索词污染成「初智齿 f(」）。
  // clean_meta_v3：艺人清洗改为保留括号（f(x) 不再退化成 `f`）；v4：and 不再当合作分隔符（RICK AND MORTY 被切成 RICK）。
  // clean_meta_v5：剥离前导/尾缀不成对孤立残缺括号（】ROTH BART BARON / 音质】哭泣少女乐队(闺泣）。
  refreshCleanAll(db, 'clean_meta_v5');
}

/**
 * 老库补齐清洗元数据（增量补丁 边界 1）：只动 clean_title / clean_artist，
 * title / artist（displayTitle）保持原样。一次最多扫 8000 行，包在同一事务里避免 8000 次 fsync。
 */
function backfillClean(db: Db): void {
  try {
    const rows = db
      .prepare(`SELECT ti, title, artist FROM tracks WHERE clean_title = '' OR clean_artist = '' OR clean_title IS NULL OR clean_artist IS NULL LIMIT 8000`)
      .all() as Array<{ ti: number; title: string; artist: string }>;
    if (!rows.length) return;
    tx(db, () => {
      const upd = db.prepare(`UPDATE tracks SET clean_title = ?, clean_artist = ? WHERE ti = ?`);
      for (const r of rows) {
        const m = cleanMetaOf(r.title, r.artist);
        upd.run(m.cleanTitle, m.cleanArtist, r.ti);
      }
    });
  } catch {
    /* 补数据失败不影响启动 */
  }
}

/**
 * 清洗元数据口径升版后的整表重算（`meta` 里留版本标记，一辈子只跑一次）。
 *
 * 与 backfillClean 的分工：那个只补「空列」，这里重算**所有行**——清洗口径变了
 * （例如 primaryArtist 以前把 `f(x)` 切成 `f(`）时，旧值非空但已经是错的。
 */
function refreshCleanAll(db: Db, version: string): number {
  try {
    const done = (db.prepare(`SELECT value FROM meta WHERE key = ?`).get(version) as { value?: string } | undefined)?.value;
    if (done) return 0;
    const rows = db.prepare(`SELECT ti, title, artist FROM tracks`).all() as Array<{ ti: number; title: string; artist: string }>;
    tx(db, () => {
      const upd = db.prepare(`UPDATE tracks SET clean_title = ?, clean_artist = ? WHERE ti = ?`);
      for (const r of rows) {
        const m = cleanMetaOf(r.title, r.artist);
        upd.run(m.cleanTitle, m.cleanArtist, r.ti);
      }
      db.prepare(`INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run(version);
    });
    return rows.length;
  } catch {
    return 0;
  }
}

/** 打开（必要时创建）库，并保证结构存在 */export function openDb(file: string = dbPath(), opts: { readOnly?: boolean } = {}): Db {
  if (!opts.readOnly) mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { readOnly: !!opts.readOnly });
  // 并发读写/只读备份打开时等待最多 5s，避免瞬间抛出 SQLITE_BUSY
  try {
    db.exec('PRAGMA busy_timeout = 5000');
  } catch {
    /* ignore */
  }
  if (!opts.readOnly) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec(readFileSync(resolve(here, 'schema.sql'), 'utf8'));
    migrate(db);
    maintain(db);
  }
  return db;
}

/** 打开时的瘦身维护：每条语句独立容错，避免单条坏 JSON 阻断后续清理与 WAL 收缩 */
function maintain(db: Db): void {
  const safeExec = (sql: string): void => {
    try {
      db.exec(sql);
    } catch {
      /* 单步失败不影响其余维护与启动 */
    }
  };
  // 播放历史是逐次事件流，只留最近 500 条，避免无限膨胀
  safeExec(`DELETE FROM play_history WHERE id NOT IN (SELECT id FROM play_history ORDER BY id DESC LIMIT 500)`);
  // 规格书 v2 5.3：歌词缓存从「纯单语」升级到「原文 + tlyric 双语」
  try {
    const lyricV2 = (db.prepare(`SELECT value FROM meta WHERE key = 'lyric_cache_v2'`).get() as { value?: string } | undefined)?.value;
    if (!lyricV2) {
      db.exec(`DELETE FROM meta WHERE key LIKE 'pi:lyric:%' OR key LIKE 'pi:lyric2:%'`);
      db.prepare(`INSERT INTO meta (key, value) VALUES ('lyric_cache_v2', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run();
    }
  } catch {
    /* ignore */
  }
  // 歌词「空结果」历史脏缓存：老实现把「没拿到」也缓存 7 天，这里一次性清掉（json_valid 防坏 JSON 炸语句）
  safeExec(`DELETE FROM meta WHERE key LIKE 'pi:lyric%' AND json_valid(value) AND json_extract(value, '$.v.lrc') = ''`);
  // 平台元数据缓存（pi:*）默认留 7 天；QQ 平台权威语种（pi:qqsonglang:*）留 30 天
  safeExec(
    `DELETE FROM meta WHERE key LIKE 'pi:%' AND key NOT LIKE 'pi:qqsonglang:%' AND json_valid(value) AND json_extract(value, '$.at') < ${Date.now() - 7 * 24 * 3600 * 1000}`
  );
  safeExec(
    `DELETE FROM meta WHERE key LIKE 'pi:qqsonglang:%' AND json_valid(value) AND json_extract(value, '$.at') < ${Date.now() - 30 * 24 * 3600 * 1000}`
  );
  // 失败且过期的音源缓存：7 天后可以重试，老记录清掉
  safeExec(
    `DELETE FROM audio_cache WHERE stream_url IS NULL AND failed_reason IS NOT NULL AND updated_at < datetime('now','localtime','-7 day')`
  );
  // 收 WAL，别让 -wal 文件一直涨
  safeExec('PRAGMA wal_checkpoint(TRUNCATE)');
}

/** 单行单列取值 */
export function scalar<T = number>(db: Db, sql: string, params: unknown[] = []): T {
  const row = db.prepare(sql).get(...(params as never[])) as Record<string, unknown> | undefined;
  if (!row) return undefined as unknown as T;
  return Object.values(row)[0] as T;
}

/** JSON 解析兜底 */
export function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

const txDepth = new WeakMap<Db, number>();

/**
 * 事务包装（支持嵌套 SAVEPOINT + 最外层 BEGIN IMMEDIATE）：
 *   · 外层事务直接抢写锁，避免并发读写升级时 SQLITE_BUSY；
 *   · 内层嵌套自动走 SAVEPOINT，不再抛 cannot start a transaction within a transaction；
 *   · ROLLBACK 包在 try/catch 里，绝不掩盖原始业务异常。
 */
export function tx<T>(db: Db, fn: () => T): T {
  const depth = txDepth.get(db) || 0;
  const sp = `sp_${depth + 1}`;
  if (depth === 0) db.exec('BEGIN IMMEDIATE');
  else db.exec(`SAVEPOINT ${sp}`);
  txDepth.set(db, depth + 1);
  try {
    const out = fn();
    if (depth === 0) db.exec('COMMIT');
    else db.exec(`RELEASE SAVEPOINT ${sp}`);
    return out;
  } catch (err) {
    try {
      if (depth === 0) db.exec('ROLLBACK');
      else db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`);
    } catch {
      /* 不掩盖原始异常 */
    }
    throw err;
  } finally {
    if (depth === 0) txDepth.delete(db);
    else txDepth.set(db, depth);
  }
}
