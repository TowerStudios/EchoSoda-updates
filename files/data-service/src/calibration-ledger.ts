/**
 * 校对账本（`track_calibration`）：决定「这一行还要不要联网再核对一次」的唯一依据。
 *
 * 为什么要这张表（2026-12-13）：
 *   旧实现把「已经校对过」记成 `tracks.tags_json` 里的一个 `"calibrated"` 字符串，有四个坏账：
 *     1. **键是 ti**：`importer --seed` 一 wipe 就重排 ti，任何按 ti 存的账都会挂到别的歌上；
 *     2. **只是个布尔**：不知道当年命中的是谁（平台 / id / 查询词 / 时长差），无法审计；
 *     3. **没有口径版本**：判定逻辑改好之后，老行带着标记永不重跑，只能靠人点 `force`；
 *     4. **污染标签维度**：`calibrated` 会被 tagdim 当成标签词落进「未归类」。
 *
 * 现在的口径：
 *   · 主键是**内容身份**（`bvid` / `归一后曲名+主艺人` / `纯曲名`），重新导入或 wipe 之后能重新挂上；
 *   · `engine` 记写入时的判定口径版本（`CAL_ENGINE`），口径升版 → 旧记录自动重跑一次；
 *   · `status` 区分 命中 / 未匹配 / 冲突 / 用户手改；未匹配带 `tries` + `next_try_at` 退避，
 *     不必每次 force 都把同一批 405 再撞一遍；
 *   · 只在**账本里**记账，不再往 tags_json 写标记。
 */
import type { Db } from './db.ts';

/**
 * 判定口径版本。改「什么算命中」就 +1 —— 库里 `engine` 低于它的记录会被当作「待重跑」。
 *
 * v1：历史遗留（旧 `calibrated` 标签迁移进来的记录，engine=0，必定重跑一次）
 * v2：2026-12-13 —— 曲名完全一致（t=4）也要求时长吻合（≤3s）或原本没有时长；
 *     声纹从「最后一档兜底」升级为「并列候选仲裁 + 兜底」。
 */
export const CAL_ENGINE = 2;

/** 身份键种类，按「稳定 → 宽松」排列（取第一条命中的记录） */
export type CalKeyKind = 'bvid' | 'clean_pair' | 'title_only';

/** matched=平台命中并写库；unmatched=没匹配上（等退避后再试）；conflict=并列候选仍需人看；user=用户手改 */
export type CalStatus = 'matched' | 'unmatched' | 'conflict' | 'user';

export interface CalKey {
  kind: CalKeyKind;
  key: string;
}

/** 参与身份键计算的字段（就是 TrackRow 的一个子集） */
export interface CalIdent {
  id?: string;
  bvid?: string | null;
  clean_title?: string;
  clean_artist?: string;
  title?: string;
  artist?: string;
}

export interface CalRecord {
  key_kind: CalKeyKind;
  id_key: string;
  ti: number | null;
  status: CalStatus;
  engine: number;
  hit_source: string;
  hit_id: string;
  hit_title: string;
  hit_artist: string;
  hit_album: string;
  tier: string;
  query: string;
  dur_diff: number;
  tries: number;
  next_try_at: string | null;
  updated_at: string;
}

export type SkipWhy = 'fresh' | 'user' | 'backoff' | 'stale-engine' | 'no-record';

export interface SkipDecision {
  skip: boolean;
  why: SkipWhy;
  record?: CalRecord;
  key?: CalKey;
}

const UNKNOWN_ARTIST = /^(未知艺人|未知歌手|未知作者|unknown(\s*artist)?|various\s*artists?)$/i;

/** 身份键用的强归一：去空白与标点、小写（与 match.normForMatch 同思路，但不剥曲名内部符号） */
export function foldKey(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 未匹配后的退避（小时）：第 1/2/3 次失败分别等 6h、12h、24h，之后固定 72h */
export function backoffHours(tries: number): number {
  if (tries <= 1) return 6;
  if (tries === 2) return 12;
  if (tries === 3) return 24;
  return 72;
}

/**
 * 一行曲目的身份键（按稳定性排序，调用方按顺序查账本，第一条命中即用）。
 *
 *   bvid        —— 上游视频 id（`tracks.id = bili_BV…` 或 `source_lock.bvid`），跨 wipe 也稳定
 *   clean_pair  —— 归一后「曲名 + 主艺人」；占位艺人（未知艺人）不参与，避免把不相干的歌绑一起
 *   title_only  —— 只剩归一后曲名（脏标题/艺人不可信时唯一可用的键）
 */
export function identityKeys(row: CalIdent): CalKey[] {
  const out: CalKey[] = [];
  const bvid =
    String(row.bvid || '').trim() || /^bili_(BV[0-9A-Za-z]+)$/.exec(String(row.id || '').trim())?.[1] || '';
  if (bvid) out.push({ kind: 'bvid', key: bvid });

  const t = foldKey(row.clean_title || row.title || '');
  const rawA = String(row.clean_artist || row.artist || '').trim();
  const a = UNKNOWN_ARTIST.test(rawA) ? '' : foldKey(rawA);
  if (t && a) out.push({ kind: 'clean_pair', key: `${t}|${a}` });
  // 只有在既无 bvid 又无有效艺人时才退化到 title_only，避免把同名不同歌手的曲目串账污染
  if (!out.length && t) out.push({ kind: 'title_only', key: t });
  return out;
}

/** 按身份键查一条账本记录（多键依次试，返回第一条命中的） */
export function ledgerLookup(db: Db, row: CalIdent): { record: CalRecord; key: CalKey } | null {
  const stmt = db.prepare(`SELECT * FROM track_calibration WHERE key_kind = ? AND id_key = ? LIMIT 1`);
  for (const key of identityKeys(row)) {
    const rec = stmt.get(key.kind, key.key) as CalRecord | undefined;
    if (rec) return { record: rec, key };
  }
  return null;
}

/**
 * 这一行要不要跳过（不联网）。
 *
 *   fresh        —— 账本里已按当前口径命中过，跳过
 *   user         —— 用户手改过，永不覆盖
 *   backoff      —— 上次未匹配，退避期还没到（force 可越过）
 *   stale-engine —— 命中记录来自旧口径，重跑一次
 *   no-record    —— 从来没核对过
 */
export function ledgerShouldSkip(
  db: Db,
  row: CalIdent,
  opts: { force?: boolean; now?: Date } = {}
): SkipDecision {
  const found = ledgerLookup(db, row);
  if (!found) return { skip: false, why: 'no-record' };
  const { record, key } = found;
  if (record.status === 'user') return { skip: true, why: 'user', record, key };
  if (record.status === 'matched') {
    if (opts.force) return { skip: false, why: 'stale-engine', record, key };
    return record.engine >= CAL_ENGINE
      ? { skip: true, why: 'fresh', record, key }
      : { skip: false, why: 'stale-engine', record, key };
  }
  // unmatched / conflict：退避期没过就不必再撞一次平台（force 可越过）
  const due = record.next_try_at ? String(record.next_try_at) : '';
  if (!opts.force && due) {
    const now = opts.now ?? new Date();
    const dueAt = new Date(due.replace(' ', 'T'));
    if (!Number.isNaN(dueAt.getTime()) && dueAt.getTime() > now.getTime()) {
      return { skip: true, why: 'backoff', record, key };
    }
  }
  return { skip: false, why: record.status === 'conflict' ? 'backoff' : 'no-record', record, key };
}

export interface LedgerWriteInput {
  ti: number | null;
  key: CalKey;
  status: CalStatus;
  hit?: { source?: string; id?: string; title?: string; artist?: string; album?: string };
  tier?: string;
  query?: string;
  durDiff?: number;
  /** 未匹配时用来算 next_try_at；传 0 表示「不要退避，下次立刻再试」 */
  tries?: number;
  engine?: number;
}

function nowLocal(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function plusHours(hours: number): string {
  const d = new Date(Date.now() + hours * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 写一条账本记录（同键覆盖：账本是「当前结论」，不是流水账） */
export function ledgerWrite(db: Db, input: LedgerWriteInput): void {
  const prev = db
    .prepare(`SELECT tries FROM track_calibration WHERE key_kind = ? AND id_key = ? LIMIT 1`)
    .get(input.key.kind, input.key.key) as { tries?: number } | undefined;
  const status = input.status;
  const tries =
    status === 'matched' || status === 'user'
      ? 0
      : Math.max(0, Number(input.tries ?? (Number(prev?.tries || 0) + 1)));
  const nextTry = status === 'unmatched' || status === 'conflict' ? plusHours(backoffHours(tries || 1)) : null;
  db.prepare(
    `INSERT INTO track_calibration
       (key_kind, id_key, ti, status, engine, hit_source, hit_id, hit_title, hit_artist, hit_album,
        tier, query, dur_diff, tries, next_try_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(key_kind, id_key) DO UPDATE SET
       ti = excluded.ti, status = excluded.status, engine = excluded.engine,
       hit_source = excluded.hit_source, hit_id = excluded.hit_id, hit_title = excluded.hit_title,
       hit_artist = excluded.hit_artist, hit_album = excluded.hit_album, tier = excluded.tier,
       query = excluded.query, dur_diff = excluded.dur_diff, tries = excluded.tries,
       next_try_at = excluded.next_try_at, updated_at = excluded.updated_at`
  ).run(
    input.key.kind,
    input.key.key,
    input.ti,
    status,
    input.engine ?? CAL_ENGINE,
    String(input.hit?.source || ''),
    String(input.hit?.id || ''),
    String(input.hit?.title || ''),
    String(input.hit?.artist || ''),
    String(input.hit?.album || ''),
    String(input.tier || ''),
    String(input.query || ''),
    Number.isFinite(Number(input.durDiff)) ? Math.round(Number(input.durDiff)) : -1,
    tries,
    nextTry,
    nowLocal()
  );
}

/** 把一行曲目在账本里的记录标记为「用户手改过，永不覆盖」（不写 title_only 避免误伤同名异曲） */
export function ledgerMarkUser(db: Db, row: CalIdent & { ti?: number }): number {
  let n = 0;
  for (const key of identityKeys(row)) {
    if (key.kind === 'title_only') continue;
    ledgerWrite(db, { ti: row.ti ?? null, key, status: 'user', tries: 0 });
    n += 1;
  }
  return n;
}

export interface LedgerStats {
  total: number;
  matched: number;
  unmatched: number;
  conflict: number;
  user: number;
  /** 命中但口径低于当前的（下次会重跑） */
  stale: number;
  /** 退避中（不会立刻联网） */
  backoff: number;
}

export function ledgerStats(db: Db): LedgerStats {
  const one = (sql: string) => Number((db.prepare(sql).get() as { n?: number } | undefined)?.n ?? 0);
  return {
    total: one(`SELECT COUNT(*) n FROM track_calibration`),
    matched: one(`SELECT COUNT(*) n FROM track_calibration WHERE status = 'matched'`),
    unmatched: one(`SELECT COUNT(*) n FROM track_calibration WHERE status = 'unmatched'`),
    conflict: one(`SELECT COUNT(*) n FROM track_calibration WHERE status = 'conflict'`),
    user: one(`SELECT COUNT(*) n FROM track_calibration WHERE status = 'user'`),
    stale: one(`SELECT COUNT(*) n FROM track_calibration WHERE status = 'matched' AND engine < ${CAL_ENGINE}`),
    backoff: one(
      `SELECT COUNT(*) n FROM track_calibration WHERE next_try_at IS NOT NULL AND next_try_at > datetime('now','localtime')`
    ),
  };
}

/**
 * 一次性迁移：把旧实现写在 `tracks.tags_json` 里的 `"calibrated"` 记号搬进账本，并从标签数组里删掉它。
 *
 * 迁移出来的记录用 `engine = 0`（低于 `CAL_ENGINE`）→ **下一轮会自动重跑一次**。
 * 这正是「逻辑修好了但老数据永远不重跑」的解药：不需要人手动 `force`。
 *
 * 幂等：meta 里有 `cal_migrated_v1` 标记就不再跑。
 */
export function migrateCalibratedTags(db: Db): { migrated: number; tagsCleaned: number } {
  const done = (db.prepare(`SELECT value FROM meta WHERE key = 'cal_migrated_v1'`).get() as { value?: string } | undefined)
    ?.value;
  if (done) return { migrated: 0, tagsCleaned: 0 };

  const rows = db
    .prepare(
      `SELECT t.ti, t.id, t.title, t.artist, t.clean_title, t.clean_artist, t.tags_json, s.bvid AS bvid
       FROM tracks t LEFT JOIN source_lock s ON s.ti = t.ti
       WHERE t.tags_json LIKE '%"calibrated"%'`
    )
    .all() as Array<{
    ti: number;
    id: string;
    title: string;
    artist: string;
    clean_title: string;
    clean_artist: string;
    tags_json: string;
    bvid: string | null;
  }>;

  const updTags = db.prepare(`UPDATE tracks SET tags_json = ? WHERE ti = ?`);
  let migrated = 0;
  let tagsCleaned = 0;
  for (const r of rows) {
    let tags: string[] = [];
    try {
      const a = JSON.parse(r.tags_json || '[]') as unknown;
      tags = Array.isArray(a) ? a.map(String) : [];
    } catch {
      tags = [];
    }
    const keys = identityKeys(r);
    const key = keys[0];
    if (key) {
      ledgerWrite(db, { ti: r.ti, key, status: 'matched', engine: 0, tier: 'legacy' });
      migrated += 1;
    }
    const cleaned = tags.filter((t) => t !== 'calibrated');
    if (cleaned.length !== tags.length) {
      updTags.run(JSON.stringify(cleaned), r.ti);
      tagsCleaned += 1;
    }
  }
  db.prepare(`INSERT INTO meta (key, value) VALUES ('cal_migrated_v1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
    String(Date.now())
  );
  return { migrated, tagsCleaned };
}
