/**
 * B 站直链锁定（规格书增量补丁 · P1）。
 *
 * 从收藏夹导入（或用户手动绑定过 bvid/cid）的曲目，把「源」钉死在那一集视频上：
 * 播放时直接按 bvid 取音频流，**绝不拿歌名去全网重搜**（否则 Live 版 / 翻唱会把原版顶掉）。
 *
 * 只有两种情况会解除：
 *   1) 用户主动点「搜索其他版本 / 手动换源」（clearLock）；
 *   2) 原视频已下架 / 404 / 抽不出音频流（调用方 catch 后 fallback 到方案 B，并推事件）。
 *
 * 存储上刻意与 audio_cache 分开：audio_cache 是「解析出来的直链」缓存，会被 refresh、
 * 被方案 B 覆盖；source_lock 是**用户意图**，只能由用户动作或失效回退来改。
 */
import type { Db } from './db.ts';
import { nowLocal } from './repo.ts';

export interface SourceLock {
  ti: number;
  locked: boolean;
  sourceType: string;
  bvid: string | null;
  cid: number | null;
  updatedAt: string;
}

export function getLock(db: Db, ti: number): SourceLock | null {
  const r = db
    .prepare(`SELECT ti, locked, source_type, bvid, cid, updated_at FROM source_lock WHERE ti = ?`)
    .get(ti) as { ti: number; locked: number; source_type: string; bvid: string | null; cid: number | null; updated_at: string } | undefined;
  if (!r || !r.locked) return null;
  return {
    ti: r.ti,
    locked: true,
    sourceType: r.source_type || 'bilibili',
    bvid: r.bvid || null,
    cid: r.cid ?? null,
    updatedAt: r.updated_at,
  };
}

export function readLockRow(db: Db, ti: number): SourceLock | null {
  const r = db
    .prepare(`SELECT ti, locked, source_type, bvid, cid, updated_at FROM source_lock WHERE ti = ?`)
    .get(ti) as { ti: number; locked: number; source_type: string; bvid: string | null; cid: number | null; updated_at: string } | undefined;
  if (!r) return null;
  return {
    ti: r.ti,
    locked: Boolean(r.locked),
    sourceType: r.source_type || 'bilibili',
    bvid: r.bvid || null,
    cid: r.cid ?? null,
    updatedAt: r.updated_at,
  };
}

export function setLock(
  db: Db,
  input: { ti: number; bvid?: string | null; cid?: number | null; sourceType?: string }
): SourceLock {
  const bvid = input.bvid && /^BV[0-9A-Za-z]{10}$/.test(input.bvid) ? input.bvid : null;
  if (!bvid) throw new Error('锁定源需要合法 bvid（形如 BV1xx411c7mD）');
  db.prepare(
    `INSERT INTO source_lock (ti, locked, source_type, bvid, cid, created_at, updated_at)
     VALUES (?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT(ti) DO UPDATE SET locked = 1, source_type = excluded.source_type,
       bvid = excluded.bvid, cid = excluded.cid, updated_at = excluded.updated_at`
  ).run(input.ti, input.sourceType || 'bilibili', bvid, input.cid ?? null, nowLocal(), nowLocal());
  return readLockRow(db, input.ti) as SourceLock;
}

/** 用户主动换源：解除锁定（下次播放按方案 B 重新找） */
export function clearLock(db: Db, ti: number): void {
  db.prepare(`UPDATE source_lock SET locked = 0, updated_at = ? WHERE ti = ?`).run(nowLocal(), ti);
}

export function lockedCount(db: Db): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM source_lock WHERE locked = 1`).get() as { n: number }).n ?? 0);
}

/** 「失效回退」也要记一笔：把锁留着（下次还能试），但标记最后一次失败原因 */
export function noteLockFailure(db: Db, ti: number, reason: string): void {
  try {
    db.prepare(`UPDATE source_lock SET updated_at = ? WHERE ti = ?`).run(nowLocal(), ti);
    db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
      `lock_fail:${ti}`,
      JSON.stringify({ reason, at: new Date().toISOString() })
    );
  } catch {
    /* 记录失败不影响播放回退 */
  }
}
