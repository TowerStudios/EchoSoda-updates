/**
 * 校对判决（纯函数，不联网）：把「这份候选能不能采信」写成**一张等级表**，
 * 替换原来散在 calibrate.ts 三轮里的三套 if。
 *
 * 为什么要抽出来（2026-12-13）：
 *   旧实现里「轮1 精确查询」在 `t===4` 时**不看时长**就采信，而「轮3 只按曲名」同样只凭曲名
 *   却要求时长差 ≤3s —— 同一份证据两个结论。对「未知艺人 / UP 主名当艺人」这类行，
 *   `artistScore` 恒为 0，轮1 直接退化成「标题一样就要」，泛化标题（Victory / Her / Journey）
 *   撞上同名曲就会被采信，把别人的专辑/封面写进来。
 *
 * 现在的口径（`judgeHits` 一张表，三轮共用）：
 *
 *   | tier        | 条件                                                         |
 *   |-------------|--------------------------------------------------------------|
 *   | exact       | 标题完全一致 t=4 且 艺人一致 a≥2                              |
 *   | exact-dur   | 标题完全一致 t=4 且 艺人名对不上/不可信，但**时长吻合**（≤3s）|
 *   | title-only  | 同 exact-dur，但本来就没有可信艺人（UP 主名/占位）：只按曲名 |
 *   | prefix      | 标题互为前缀 t=3 且 艺人一致 a≥2                              |
 *
 *   「包含」（t=2）一律不采信：同名不同曲、合集、剪过前奏的版本全在这个档里，收益不值风险。
 *   时长差 >3s 又对不上艺人的 t=4 也不采信 —— 宁可不匹配，也不拿错歌的封面把列表弄脏。
 *
 * 并列候选（rivals）：同一 tier、同一 t、时长都在容差内，但**平台给的艺人名不一致** ——
 * 这是「同名不同曲」的典型形态。judgeHits 会把它们带出来，由调用方交给声纹仲裁。
 */
import type { OnlineHit } from './musicsearch.ts';
import { toHalfWidth, tradToSimp } from './match.ts';

/** 时长容差（秒）：国内源是母带直出，3s 内的差异基本就是同一段录音 */
export const DUR_TOL_SEC = 3;

export type JudgeTier = 'exact' | 'exact-dur' | 'title-only' | 'prefix';

export interface JudgeWant {
  /** 要核对的曲名（调用方传 clean_title 优先，同 calibrate.ts 的口径） */
  title: string;
  /** 要核对的艺人 */
  artist: string;
  /** 秒；0 表示库里没有时长（本地文件夹导入常见） */
  duration: number;
  /** 艺人字段可信（title/platform/seed）：false = UP 主名 / 占位，不能作为采信依据 */
  artistOk: boolean;
}

export interface ScoredHit {
  hit: OnlineHit;
  t: number;
  a: number;
  durDiff: number;
  near: boolean;
}

export interface Judgement {
  hit: OnlineHit;
  tier: JudgeTier;
  t: number;
  a: number;
  durDiff: number;
  /** 同 tier 同标题、时长也在容差内，但艺人名不一致的其它候选（交给声纹仲裁） */
  rivals: OnlineHit[];
}

export function fold(s: string): string {
  return tradToSimp(toHalfWidth(String(s || '')))
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 标题相似度：完全一致 4 / 互为前缀 3 / 包含 2 / 不像 0 */
export function titleScore(a: string, b: string): number {
  const x = fold(a);
  const y = fold(b);
  if (!x || !y) return 0;
  if (x === y) return 4;
  if (x.startsWith(y) || y.startsWith(x)) return 3;
  if (x.includes(y) || y.includes(x)) return 2;
  return 0;
}

function splitArtistTokens(raw: string): string[] {
  return String(raw || '')
    .split(/\s*(?:\/|,|，|&|、|;|；|\bfeat\.?\b|\bft\.?\b)\s*/i)
    .map((p) => fold(p))
    .filter(Boolean);
}

/** 艺人相似度：整体一致或主艺人完全一致 2 / 合作列表里命中其一 1 / 0（先切分隔符再 fold，修复旧版切不出多艺人的 bug） */
export function artistScore(trackArtist: string, hitArtist: string): number {
  const x = fold(trackArtist);
  const y = fold(hitArtist);
  if (!x || !y) return 0;
  if (x === y) return 2;
  const xParts = splitArtistTokens(trackArtist);
  const yParts = splitArtistTokens(hitArtist);
  if (!xParts.length || !yParts.length) return 0;
  // 主艺人完全一致（如 `Artist A` 对上 `Artist A / Artist B`）也视作高可信一致
  if (xParts[0] === yParts[0]) return 2;
  if (xParts.some((xp) => yParts.some((yp) => xp === yp || (xp.length >= 2 && yp.length >= 2 && (xp.includes(yp) || yp.includes(xp)))))) {
    return 1;
  }
  return 0;
}

/** 给每个候选算分（供排序与审计用，不含判决） */
export function scoreHits(want: JudgeWant, hits: OnlineHit[]): ScoredHit[] {
  const wantDur = Number(want.duration || 0);
  return hits.map((hit) => {
    const hitDur = Number(hit.duration || 0);
    const durDiff = wantDur && hitDur ? Math.abs(wantDur - hitDur) : -1;
    // 库里没有时长（或候选没给）就无法用时长反驳，按「吻合」处理（与旧行为一致，但只对 t=4 生效）
    const near = durDiff < 0 ? !wantDur : durDiff <= DUR_TOL_SEC;
    return { hit, t: titleScore(want.title, hit.title), a: artistScore(want.artist, hit.artist), durDiff, near };
  });
}

/** tier 的强弱（越大越可信）；用于排序与「并列」判定 */
export function tierRank(tier: JudgeTier): number {
  return tier === 'exact' ? 4 : tier === 'exact-dur' ? 3 : tier === 'title-only' ? 2 : 1;
}

/** 单条候选能进哪个档；null = 不采信 */
export function tierOf(s: ScoredHit, want: JudgeWant): JudgeTier | null {
  if (s.t === 4) {
    if (s.a >= 2) return 'exact';
    if (s.near) return want.artistOk ? 'exact-dur' : 'title-only';
    return null;
  }
  if (s.t === 3 && s.a >= 2) return 'prefix';
  return null;
}

/**
 * 判决：给出这份候选里最可信的一条，以及和它并列的「同名不同曲」候选。
 * 没有任何候选进档 → null（调用方按「未匹配」处理）。
 */
export function judgeHits(want: JudgeWant, hits: OnlineHit[]): Judgement | null {
  const scored: Array<ScoredHit & { tier: JudgeTier }> = [];
  for (const s of scoreHits(want, hits)) {
    const tier = tierOf(s, want);
    if (tier) scored.push({ ...s, tier });
  }
  if (!scored.length) return null;

  scored.sort(
    (x, y) =>
      tierRank(y.tier) - tierRank(x.tier) ||
      y.t - x.t ||
      y.a - x.a ||
      Number(y.near) - Number(x.near) ||
      // 都没问题的前提下，谁的时长更接近就用谁
      (x.durDiff < 0 ? Number.MAX_SAFE_INTEGER : x.durDiff) - (y.durDiff < 0 ? Number.MAX_SAFE_INTEGER : y.durDiff)
  );
  const best = scored[0];
  /** 并列：同档、同标题、时长都在容差内，但平台给的艺人名不一样（= 同名不同曲的形态） */
  const rivals = scored
    .slice(1)
    .filter((s) => tierRank(s.tier) === tierRank(best.tier) && s.t === best.t && s.near && fold(s.hit.artist) !== fold(best.hit.artist))
    .map((s) => s.hit);

  return { hit: best.hit, tier: best.tier, t: best.t, a: best.a, durDiff: best.durDiff, rivals };
}

/**
 * 声纹仲裁：拿识曲结果去候选里挑最像的一条（识曲只当**仲裁者**，不当发现者）。
 *
 * 只在 judgeHits 报出 rivals 时才调用 —— 全量先跑识曲要拉流/抽帧，成本比搜索贵一个量级。
 * 返回 null 表示「识曲也不足以定夺」，调用方保持原选择并把账本记成 conflict。
 */
export function arbitrateWithRecognition(
  candidates: OnlineHit[],
  rec: { title: string; artist: string }
): OnlineHit | null {
  const rt = fold(rec.title);
  const ra = fold(rec.artist);
  if (!rt) return null;
  let best: { hit: OnlineHit; s: number } | null = null;
  for (const hit of candidates) {
    // 识曲的曲名必须能和候选对上（完全一致或互为前缀），否则它只是在说「我认出了别的歌」
    const t = titleScore(rec.title, hit.title);
    if (t < 3) continue;
    const a = ra ? artistScore(rec.artist, hit.artist) : 0;
    const s = t + a;
    if (!best || s > best.s) best = { hit, s };
  }
  return best ? best.hit : null;
}
