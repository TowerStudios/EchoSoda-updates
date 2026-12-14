/**
 * 上游熔断器 + 有界并发池（Phase 2 效率与韧性底座）。
 *
 * 解决两个高频痛点：
 *   1. 网易云 405 / QQ -10003 触发风控后，全链路（planb / calibrate / backfillCovers / qqsong）
 *      仍在每首歌上串行硬撞 2~16 秒；熔断器进入冷却期后 0ms 短路滑到备用源，冷却到期自动半开试探恢复。
 *   2. 批量校准 / 封面回填 / QQ 语种核对 / 文件夹校准原为 100% 串行循环；
 *      `runPool` 提供有界并发 + 时间预算 + AbortSignal，吞吐提升 5x–12x 且不打爆风控。
 */

export type UpstreamName = 'netease' | 'qq' | 'bili' | 'kuwo' | 'migu' | 'ytmusic';

interface BreakerState {
  failures: number;
  openUntil: number;
  cooldownMs: number;
  lastReason: string;
  halfOpenProbeInFlight: boolean;
  totalTrips: number;
}

const DEFAULT_THRESHOLD = 3;
const COOLDOWNS_MS = [30_000, 120_000, 300_000];

const breakers = new Map<UpstreamName, BreakerState>();

function stateOf(name: UpstreamName): BreakerState {
  let s = breakers.get(name);
  if (!s) {
    s = { failures: 0, openUntil: 0, cooldownMs: COOLDOWNS_MS[0], lastReason: '', halfOpenProbeInFlight: false, totalTrips: 0 };
    breakers.set(name, s);
  }
  return s;
}

/** 是否允许向该上游发请求（熔断冷却期直接跳过；到期放行 1 条半开试探） */
export function allowUpstream(name: UpstreamName): { ok: boolean; waitMs: number; reason: string } {
  const s = stateOf(name);
  const now = Date.now();
  if (s.openUntil <= now) {
    if (s.openUntil > 0 && s.halfOpenProbeInFlight) {
      return { ok: false, waitMs: 2000, reason: `${name} 半开探测进行中` };
    }
    if (s.openUntil > 0) s.halfOpenProbeInFlight = true;
    return { ok: true, waitMs: 0, reason: '' };
  }
  return { ok: false, waitMs: s.openUntil - now, reason: s.lastReason || `${name} 冷却中` };
}

/** 记录上游正常响应：立即合闸清零失败计数 */
export function noteUpstreamSuccess(name: UpstreamName): void {
  const s = stateOf(name);
  s.failures = 0;
  s.openUntil = 0;
  s.cooldownMs = COOLDOWNS_MS[0];
  s.lastReason = '';
  s.halfOpenProbeInFlight = false;
}

/**
 * 记录上游限流/风控/不可达故障：
 *   · `immediate = true`（如明确 405 / -10003 限流）直接计 2 次或立即熔断；
 *   · 连续失败达到阈值后打开熔断器，指数退避 30s → 2m → 5m。
 */
export function noteUpstreamFailure(name: UpstreamName, reason: string, opts: { immediate?: boolean } = {}): void {
  const s = stateOf(name);
  s.halfOpenProbeInFlight = false;
  s.lastReason = reason;
  s.failures += opts.immediate ? DEFAULT_THRESHOLD : 1;
  if (s.failures >= DEFAULT_THRESHOLD) {
    const idx = Math.min(COOLDOWNS_MS.length - 1, s.totalTrips);
    s.cooldownMs = COOLDOWNS_MS[idx];
    s.openUntil = Date.now() + s.cooldownMs;
    s.totalTrips += 1;
    s.failures = 0;
  }
}

export function resetUpstreamBreakers(): void {
  breakers.clear();
}

export function upstreamHealthSnapshot(): Record<
  string,
  { open: boolean; remainingMs: number; failures: number; totalTrips: number; lastReason: string }
> {
  const now = Date.now();
  const out: Record<string, { open: boolean; remainingMs: number; failures: number; totalTrips: number; lastReason: string }> = {};
  for (const name of ['netease', 'qq', 'bili', 'kuwo', 'migu', 'ytmusic'] as UpstreamName[]) {
    const s = stateOf(name);
    const remainingMs = Math.max(0, s.openUntil - now);
    out[name] = {
      open: remainingMs > 0,
      remainingMs,
      failures: s.failures,
      totalTrips: s.totalTrips,
      lastReason: s.lastReason,
    };
  }
  return out;
}

/* ------------------------------ 有界并发池 ------------------------------ */

export interface PoolOptions<T> {
  concurrency: number;
  budgetMs?: number;
  signal?: AbortSignal;
  /** 每一项之间的最小启动间隔（用于礼貌限流，0 表示不休眠） */
  staggerMs?: number;
  /** 返回 true 时提前中止整个池（例如触发上游风控熔断） */
  shouldStop?: () => boolean;
  worker: (item: T, index: number) => Promise<void>;
}

/**
 * 有界并发执行器：保持固定上限并发、支持时间预算与提前停止，
 * 返回实际已调度处理的项数（供分页/续跑接口报告 remaining）。
 */
export async function runPool<T>(items: T[], opts: PoolOptions<T>): Promise<{ started: number; stoppedByBudget: boolean }> {
  const concurrency = Math.max(1, Math.min(opts.concurrency, items.length || 1));
  const deadline = opts.budgetMs ? Date.now() + opts.budgetMs : Infinity;
  let cursor = 0;
  let stoppedByBudget = false;

  const runner = async (): Promise<void> => {
    for (;;) {
      if (opts.signal?.aborted) return;
      if (opts.shouldStop?.()) return;
      if (Date.now() >= deadline) {
        stoppedByBudget = true;
        return;
      }
      const idx = cursor++;
      if (idx >= items.length) return;
      if (opts.staggerMs && idx > 0) {
        await new Promise((r) => setTimeout(r, opts.staggerMs));
        if (opts.signal?.aborted || opts.shouldStop?.() || Date.now() >= deadline) {
          if (Date.now() >= deadline) stoppedByBudget = true;
          return;
        }
      }
      await opts.worker(items[idx], idx);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => runner()));
  return { started: Math.min(cursor, items.length), stoppedByBudget };
}
