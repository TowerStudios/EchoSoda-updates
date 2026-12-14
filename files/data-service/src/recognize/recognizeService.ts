/**
 * 双引擎瀑布流调度（规格书 §4.3）
 *
 *   Stage 1 网易云（directClient，0 海外流量）
 *     └── 未命中 && 允许兜底 && 代理就绪 → Stage 2 Shazam（proxyClient）
 *
 * 另外提供 `recognizeFileHybrid()`：本地音频文件识曲（ffmpeg 抽中段 8s → 同一套管线），
 * ffmpeg 子进程登记进会话，中止时被 killProcessTree 强杀。
 */
import { spawn } from 'node:child_process';
import { recognizeWithNetease } from './ncmProvider.ts';
import { proxyReady, recognizeWithShazam } from './shazamProvider.ts';
import { registerChild } from './sessionManager.ts';
import { parseWav, resampleToFloat, toMono } from './wavUtils.ts';
import { killProcessTree } from '../playjob.ts';
import { getProxyEndpoint } from '../net.ts';
import { MEDIA_UA } from '../srv-helpers.ts';
import type { RecognizeAttemptResult, RecognizeEngine } from './types.ts';

/** 低于这个长度没法做指纹 */
const MIN_SECONDS = 2.5;

export interface HybridParams {
  /** 16kHz / 16-bit / Mono WAV */
  wavBuffer: Buffer;
  sessionId: string;
  attempt: number;
  /** 第 1 轮 false、第 2 轮 true */
  allowFallback: boolean;
  signal: AbortSignal;
  /**
   * 诊断用：强制只跑某一个引擎（`netease` / `shazam`），默认两段式自动。
   * `shazam` 直接跳过网易云，用来单独验证代理兜底链路。
   */
  forceEngine?: 'netease' | 'shazam';
}

export async function runHybridRecognize(p: HybridParams): Promise<RecognizeAttemptResult> {
  const start = Date.now();
  const enginesTried: RecognizeEngine[] = [];
  const base = { sessionId: p.sessionId, attempt: p.attempt };

  let pcm16k: Int16Array;
  let sampleRate = 16000;
  try {
    const wav = parseWav(p.wavBuffer);
    pcm16k = toMono(wav);
    sampleRate = wav.sampleRate;
    if (wav.durationSec < MIN_SECONDS) {
      return { ...base, matched: false, enginesTried, fallbackSkippedReason: 'AUDIO_TOO_SHORT', elapsedMs: Date.now() - start, error: 'AUDIO_TOO_SHORT' };
    }
  } catch (err) {
    return { ...base, matched: false, enginesTried, elapsedMs: Date.now() - start, error: err instanceof Error ? err.message : String(err) };
  }

  const wantNetease = p.forceEngine !== 'shazam';
  const wantShazam = p.forceEngine !== 'netease';

  // ── Stage 1：网易云（48kHz mono float 是 afp.wasm 的硬要求）
  let ncmError: string | undefined;
  if (wantNetease) {
    enginesTried.push('netease');
    const pcm48k = resampleToFloat(pcm16k, sampleRate, 48000);
    const seconds = Math.max(3, Math.min(10, Math.round(pcm16k.length / sampleRate)));
    const ncm = await recognizeWithNetease(pcm48k, { signal: p.signal, timeoutMs: 4000, seconds });
    if (p.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (ncm.matched && ncm.track) {
      return { ...base, matched: true, track: ncm.track, candidates: ncm.candidates, enginesTried, elapsedMs: Date.now() - start };
    }
    ncmError = ncm.error;
  }

  // ── Stage 2 前置判断（forceEngine='netease' 时严禁落入 Shazam）
  if (!wantShazam) {
    return { ...base, matched: false, enginesTried, fallbackSkippedReason: 'DISABLED_FOR_ATTEMPT', elapsedMs: Date.now() - start, error: ncmError };
  }
  if (!p.allowFallback && p.forceEngine !== 'shazam') {
    return { ...base, matched: false, enginesTried, fallbackSkippedReason: 'DISABLED_FOR_ATTEMPT', elapsedMs: Date.now() - start, error: ncmError };
  }
  if (!proxyReady()) {
    return { ...base, matched: false, enginesTried, fallbackSkippedReason: 'PROXY_UNAVAILABLE', elapsedMs: Date.now() - start, error: ncmError };
  }

  // ── Stage 2：Shazam（只传指纹，走 proxyClient）
  enginesTried.push('shazam');
  const pcm16 = sampleRate === 16000 ? pcm16k : resampleInt16To(pcm16k, sampleRate, 16000);
  const shz = await recognizeWithShazam(pcm16, { signal: p.signal, timeoutMs: 6000 });
  if (p.signal.aborted) throw new DOMException('Aborted', 'AbortError');
  return {
    ...base,
    matched: shz.matched,
    track: shz.track,
    candidates: shz.candidates,
    enginesTried,
    fallbackSkippedReason: shz.skipped,
    elapsedMs: Date.now() - start,
    error: shz.error ?? (shz.matched ? undefined : ncmError),
  };
}

function resampleInt16To(pcm: Int16Array, from: number, to: number): Int16Array {
  const f = resampleToFloat(pcm, from, to);
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(f[i] * 32768)));
  return out;
}

/* ------------------------------ 本地文件识曲 ------------------------------ */

export const FFMPEG_BIN = (): string => String(process.env.ECHOSODA_FFMPEG || 'ffmpeg');

/** 用 ffmpeg 抽一段 16kHz mono WAV（支持本地文件与 http(s) 直链：自动带 B站/网易/QQ Referer 与 YT 代理，带超时与上限，零临时目录泄漏） */
async function extractSample(file: string, sessionId: string, offsetSec: number | null, signal: AbortSignal): Promise<Buffer> {
  const args = ['-v', 'error'];
  if (/^https?:\/\//i.test(file)) {
    let referer = 'https://www.bilibili.com/';
    try {
      const h = new URL(file).hostname.toLowerCase();
      if (/126\.net|163\.com/.test(h)) referer = 'https://music.163.com/';
      else if (/qq\.com|gtimg\.cn/.test(h)) referer = 'https://y.qq.com/';
      else if (/kuwo\.cn|kwcdn/.test(h)) referer = 'https://www.kuwo.cn/';
      else if (/migu/.test(h)) referer = 'https://music.migu.cn/';
      else if (/googlevideo\.com|youtube\.com/.test(h)) {
        referer = 'https://music.youtube.com/';
        const ep = getProxyEndpoint();
        if (ep) args.push('-http_proxy', `http://${ep.host}:${ep.port}`);
      }
    } catch {
      /* ignore */
    }
    args.push('-headers', `Referer: ${referer}\r\nUser-Agent: ${MEDIA_UA}\r\n`);
  }
  if (offsetSec != null && offsetSec >= 0) args.push('-ss', String(offsetSec));
  args.push('-i', file, '-t', '8', '-ar', '16000', '-ac', '1', '-f', 'wav', 'pipe:1');
  const child = spawn(FFMPEG_BIN(), args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  registerChild(sessionId, child.pid);
  const killTree = (): void => {
    try {
      killProcessTree(child.pid);
      child.kill('SIGKILL');
    } catch {
      /* 已退出 */
    }
  };
  const onAbort = (): void => killTree();
  signal.addEventListener('abort', onAbort, { once: true });
  const timeout = setTimeout(() => killTree(), 18_000);
  try {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const errs: Buffer[] = [];
    child.stdout?.on('data', (c: Buffer) => {
      totalBytes += c.length;
      if (totalBytes > 4 * 1024 * 1024) {
        killTree();
        return;
      }
      chunks.push(Buffer.from(c));
    });
    child.stderr?.on('data', (c: Buffer) => {
      if (errs.length < 16) errs.push(Buffer.from(c));
    });
    const code: number = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (c) => resolve(c ?? -1));
    });
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    if (code !== 0) throw new Error(`ffmpeg 抽片段失败（exit=${code}）：${Buffer.concat(errs).toString('utf8').slice(0, 200)}`);
    const buf = Buffer.concat(chunks);
    if (buf.length < 1024) throw new Error('ffmpeg 抽出的片段是空的');
    return buf;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', onAbort);
  }
}

export interface FileRecognizeParams {
  filePath: string;
  sessionId: string;
  offsetSec?: number | null;
  allowFallback: boolean;
  signal: AbortSignal;
}

/**
 * **任意音源**识曲（本地文件 / http(s) 直链都行）：ffmpeg 抽 8s → 同一个两段式管线。
 *
 * 直链这条是给「脏标题」用的：B 站搬运标题切不出艺人，但我们本来就能解析出音频直链，
 * 直接让 ffmpeg 读 URL 抽一段中段音频去识曲 —— 不依赖 ACRCloud key，网易云指纹即可命中。
 */
export async function recognizeSourceHybrid(p: FileRecognizeParams): Promise<RecognizeAttemptResult> {
  const wav = await extractSample(p.filePath, p.sessionId, p.offsetSec ?? null, p.signal);
  return runHybridRecognize({
    wavBuffer: wav,
    sessionId: p.sessionId,
    attempt: 2,
    allowFallback: p.allowFallback,
    signal: p.signal,
  });
}

/** 本地文件识曲：抽片段后走完全相同的两段式管线 */
export async function recognizeFileHybrid(p: FileRecognizeParams): Promise<RecognizeAttemptResult> {
  const wav = await extractSample(p.filePath, p.sessionId, p.offsetSec ?? null, p.signal);
  return runHybridRecognize({
    wavBuffer: wav,
    sessionId: p.sessionId,
    attempt: 2,
    allowFallback: p.allowFallback,
    signal: p.signal,
  });
}
