/**
 * 音源健康面板（P3）：各音源最近的表现一眼可见，某一家改版/限流能第一时间看到。
 * 数据全部来自现有表，零额外网络请求：
 *   audio_cache.failed_reason + source  → 最近解析失败按来源聚合
 *   audio_blobs.source                  → 5GB 池命中分布
 *   source_lock                         → 直链锁定/锚点状态
 * 纯本地计算，挂到 routes-audio。
 */
import type { Db } from './db.ts';

export interface SourceHealth {
  /** 音源标识：bili / netease / qq / kuwo / migu / ytmusic / local */
  source: string;
  /** 该源在 5GB 缓存池里的命中数（历史成功落盘量） */
  cacheHits: number;
  /** audio_cache 里该源最近一次失败的原因与时间 */
  lastFailure: { reason: string; at: string } | null;
  /** audio_cache 里该源最近一次成功解析时间 */
  lastSuccessAt: string | null;
  /** 该源当前仍有效的直链数（expires_at 未过期） */
  liveStreams: number;
  /** 失败缓存数（failureFresh 命中的那些，6 小时内会钉 501） */
  freshFailures: number;
}

export interface AudioHealthReport {
  sources: SourceHealth[];
  /** 5GB 缓存池 */
  pool: { fileCount: number; usedBytes: number };
  /** B 站直链锁定 */
  locks: { locked: number; total: number };
  /** 最近 10 条解析失败（全源，倒序） */
  recentFailures: Array<{ ti: number; source: string; reason: string; at: string }>;
  generatedAt: string;
}

const SOURCE_ORDER = ['bili', 'netease', 'qq', 'kuwo', 'migu', 'ytmusic', 'local', 'bilibili-locked'];

export function audioHealth(db: Db): AudioHealthReport {
  // audio_cache 按来源聚合（一个来源一行）
  const cacheRows = db
    .prepare(
      `SELECT source,
              SUM(CASE WHEN stream_url IS NOT NULL AND stream_url != '' THEN 1 ELSE 0 END) AS streams,
              SUM(CASE WHEN failed_reason IS NOT NULL AND failed_reason != '' THEN 1 ELSE 0 END) AS failures,
              MAX(CASE WHEN failed_reason IS NOT NULL AND failed_reason != '' THEN updated_at END) AS last_fail_at,
              MAX(CASE WHEN stream_url IS NOT NULL AND stream_url != '' THEN updated_at END) AS last_ok_at,
              MAX(CASE
                    WHEN failed_reason IS NOT NULL AND failed_reason != ''
                    THEN json_object('reason', failed_reason, 'at', updated_at)
                  END) AS last_fail
       FROM audio_cache GROUP BY source`
    )
    .all() as Array<{
    source: string | null;
    streams: number;
    failures: number;
    last_fail_at: string | null;
    last_ok_at: string | null;
    last_fail: string | null;
  }>;

  // 5GB 池按来源分布
  const blobRows = db
    .prepare(`SELECT source, COUNT(*) AS n, SUM(size) AS bytes FROM audio_blobs GROUP BY source`)
    .all() as Array<{ source: string; n: number; bytes: number | null }>;
  const blobMap = new Map(blobRows.map((r) => [r.source || 'unknown', r]));

  const lockRow = db
    .prepare(`SELECT SUM(CASE WHEN locked=1 THEN 1 ELSE 0 END) AS locked, COUNT(*) AS total FROM source_lock`)
    .get() as { locked: number | null; total: number };

  const sources: SourceHealth[] = [];
  const seen = new Set<string>();
  const push = (source: string, row?: (typeof cacheRows)[number]) => {
    if (seen.has(source)) return;
    seen.add(source);
    let lastFailure: { reason: string; at: string } | null = null;
    if (row?.last_fail) {
      try {
        lastFailure = JSON.parse(row.last_fail);
      } catch {
        lastFailure = null;
      }
    }
    sources.push({
      source,
      cacheHits: blobMap.get(source)?.n ?? 0,
      lastFailure,
      lastSuccessAt: row?.last_ok_at ?? null,
      liveStreams: Number(row?.streams ?? 0),
      freshFailures: Number(row?.failures ?? 0),
    });
  };
  // 固定顺位在前，出现过的其他来源排后
  for (const s of SOURCE_ORDER) {
    const row = cacheRows.find((r) => (r.source || 'unknown') === s);
    if (row || blobMap.has(s)) push(s, row);
  }
  for (const r of cacheRows) {
    const s = r.source || 'unknown';
    if (!seen.has(s)) push(s, r);
  }
  for (const [s] of blobMap) {
    if (!seen.has(s)) push(s);
  }

  const recentFailures = db
    .prepare(
      `SELECT ti, source, failed_reason AS reason, updated_at AS at
       FROM audio_cache
       WHERE failed_reason IS NOT NULL AND failed_reason != ''
       ORDER BY updated_at DESC LIMIT 10`
    )
    .all() as Array<{ ti: number; source: string; reason: string; at: string }>;

  const pool = blobRows.reduce(
    (acc, r) => ({ fileCount: acc.fileCount + r.n, usedBytes: acc.usedBytes + Number(r.bytes ?? 0) }),
    { fileCount: 0, usedBytes: 0 }
  );

  return {
    sources,
    pool,
    locks: { locked: Number(lockRow.locked ?? 0), total: Number(lockRow.total ?? 0) },
    recentFailures,
    generatedAt: new Date().toISOString(),
  };
}
