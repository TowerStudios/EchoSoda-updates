/**
 * 听歌识曲：统一类型与错误码（规格书 §4.3）
 */
export type RecognizeEngine = 'netease' | 'shazam';

export interface RecognizedTrack {
  engine: RecognizeEngine;
  /** 0 ~ 1（上游给了才算） */
  confidence?: number;
  title: string;
  artist: string;
  artists: string[];
  album?: string;
  coverUrl?: string;
  durationMs?: number;
  /** 网易云命中时直出：可直接复用双语歌词 / 封面管线 */
  neteaseId?: string;
  /** Shazam 命中时的 ISRC，便于回查网易云或本地库 */
  isrc?: string;
  shazamKey?: string;
}

export type FallbackSkipReason =
  /** 第 1 轮（4s）按规格书不触发兜底 */
  | 'DISABLED_FOR_ATTEMPT'
  /** 内置 mihomo 没跑 / 没配订阅 / 节点全挂 */
  | 'PROXY_UNAVAILABLE'
  /** 用户取消、关浮层、切歌 */
  | 'ABORTED'
  /** 音频太短，无从比对 */
  | 'AUDIO_TOO_SHORT';

export interface RecognizeAttemptResult {
  sessionId: string;
  attempt: number;
  matched: boolean;
  track?: RecognizedTrack;
  /** 最多 Top 3 候选，供用户纠错 */
  candidates?: RecognizedTrack[];
  enginesTried: RecognizeEngine[];
  fallbackSkippedReason?: FallbackSkipReason;
  elapsedMs: number;
  error?: string;
}

export interface ProviderResult {
  matched: boolean;
  track?: RecognizedTrack;
  candidates?: RecognizedTrack[];
  error?: string;
  /** 该引擎其实没被真正发起（例如代理不可用） */
  skipped?: FallbackSkipReason;
}
