/**
 * 听歌识曲（audio fingerprint recognition）
 *
 * 用途：导入的曲目元数据是脏的（B 站搬运标题、本地文件没标签）时，
 * 靠**音频本身**把它认回来 —— 比「按曲名去搜」可靠得多，也不受中日韩写法影响。
 *
 * provider 链（按优先级，谁配了用谁）：
 *   1) ACRCloud —— 业界标准，中日韩流行覆盖最好。
 *      需要 `ECHOSODA_ACRCLOUD_HOST` / `ECHOSODA_ACRCLOUD_KEY` / `ECHOSODA_ACRCLOUD_SECRET`。
 *   2) AcoustID —— 开源（MusicBrainz），指纹用 chromaprint 本地算。
 *      需要 `ECHOSODA_ACOUSTID_KEY`（acoustid.org 免费注册 App 拿 key）。
 *   两个都没配 = 未配置：`recognizeFile()` 直接返回 null，**不阻断**导入与校对。
 *
 * 指纹本地提取用 ffmpeg（`-f chromaprint`）；没有 ffmpeg 时同样优雅失败。
 *
 * 已实测：网易云自家 `/api/music/audio/match` 对第三方请求一律 `{"code":400,"msg":"参数错误"}`
 * （它要客户端签名），所以不走那条路。
 */
import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cachedBlob } from './audio-cache.ts';

const run = promisify(execFile);

export interface Recognition {
  title: string;
  artists: string;
  album: string;
  /** 识别服务给的唯一编号（ACRCloud 是 acrid，AcoustID 是 recording id） */
  externalId: string;
  provider: 'acrcloud' | 'acoustid';
  /** 置信度 0~100 */
  score: number;
}

export interface RecognizerState {
  /** 有任何一个 provider 可用 */
  ready: boolean;
  acrcloud: boolean;
  acoustid: boolean;
  /** ffmpeg 是否可用（AcoustID 与切片都依赖它） */
  ffmpeg: boolean;
  /** 给前端/设置页看的一句话 */
  hint: string;
}

function env(name: string): string {
  return String(process.env[name] || '').trim();
}

async function hasFfmpeg(): Promise<boolean> {
  try {
    await run('ffmpeg', ['-version'], { timeout: 8000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export async function recognizerState(): Promise<RecognizerState> {
  const acrcloud = Boolean(env('ECHOSODA_ACRCLOUD_HOST') && env('ECHOSODA_ACRCLOUD_KEY') && env('ECHOSODA_ACRCLOUD_SECRET'));
  const acoustid = Boolean(env('ECHOSODA_ACOUSTID_KEY'));
  const ffmpeg = await hasFfmpeg();
  const ready = ffmpeg && (acrcloud || acoustid);
  return {
    ready,
    acrcloud,
    acoustid,
    ffmpeg,
    hint: ready
      ? `识曲可用：${acrcloud ? 'ACRCloud' : ''}${acrcloud && acoustid ? ' + ' : ''}${acoustid ? 'AcoustID' : ''}`
      : !ffmpeg
        ? '识曲不可用：没找到 ffmpeg（无法提取音频指纹）'
        : '识曲未配置：需要 ACRCloud（ECHOSODA_ACRCLOUD_HOST/KEY/SECRET）或 AcoustID key（ECHOSODA_ACOUSTID_KEY）',
  };
}

/* ------------------------------ ffmpeg 切片 ------------------------------ */

/** 从音频里切一段（默认 10s，从 25% 处开始，避开前奏静音），转成指定格式 */
async function cut(file: string, opts: { seconds?: number; format: 'mp3' | 'raw' }): Promise<{ path: string; dir: string }> {
  const seconds = Math.max(6, Math.min(15, opts.seconds ?? 10));
  const dir = mkdtempSync(join(tmpdir(), 'echosoda-rec-'));
  let total = 0;
  try {
    total = Math.max(1, statSync(file).size);
  } catch {
    total = 0;
  }
  const start = Math.max(0, Math.round(seconds * 1.2));
  const out = join(dir, opts.format === 'mp3' ? 'sample.mp3' : 'fp.raw');
  const args =
    opts.format === 'mp3'
      ? ['-y', '-v', 'error', '-ss', String(start), '-t', String(seconds), '-i', file, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', out]
      : ['-y', '-v', 'error', '-ss', String(start), '-t', '20', '-i', file, '-vn', '-f', 'chromaprint', '-fp_format', 'base64', out];
  void total;
  await run('ffmpeg', args, { timeout: 30000, windowsHide: true });
  return { path: out, dir };
}

/* ------------------------------ AcoustID ------------------------------ */

async function viaAcoustId(file: string): Promise<Recognition | null> {
  const key = env('ECHOSODA_ACOUSTID_KEY');
  if (!key) return null;
  let dir = '';
  try {
    const fp = await cut(file, { format: 'raw' });
    dir = fp.dir;
    const fingerprint = readFileSync(fp.path, 'utf8').trim();
    if (!fingerprint) return null;
    const u =
      `https://api.acoustid.org/v2/lookup?client=${encodeURIComponent(key)}` +
      `&meta=recordings+releasegroups&duration=20&fingerprint=${encodeURIComponent(fingerprint)}`;
    const res = await fetch(u, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const j = (await res.json()) as any;
    const best = (j?.results || [])
      .filter((r: any) => r?.recordings?.length)
      .sort((a: any, b: any) => Number(b.score || 0) - Number(a.score || 0))[0];
    const rec = best?.recordings?.[0];
    if (!rec?.title) return null;
    return {
      title: String(rec.title),
      artists: (rec.artists || []).map((a: any) => String(a?.name || '')).filter(Boolean).join(' / '),
      album: String(rec.releasegroups?.[0]?.title || ''),
      externalId: String(rec.id || ''),
      provider: 'acoustid',
      score: Math.round(Number(best.score || 0) * 100),
    };
  } catch {
    return null;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------------ ACRCloud ------------------------------ */

async function viaAcrCloud(file: string): Promise<Recognition | null> {
  const host = env('ECHOSODA_ACRCLOUD_HOST');
  const key = env('ECHOSODA_ACRCLOUD_KEY');
  const secret = env('ECHOSODA_ACRCLOUD_SECRET');
  if (!host || !key || !secret) return null;
  let dir = '';
  try {
    const sample = await cut(file, { format: 'mp3', seconds: 10 });
    dir = sample.dir;
    const bytes = readFileSync(sample.path);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    // ACRCloud 签名：HMAC-SHA1(method \n uri \n access_key \n data_type \n signature_version \n timestamp)
    const toSign = ['POST', '/v1/identify', key, 'audio', '1', timestamp].join('\n');
    const sign = createHmac('sha1', secret).update(toSign).digest('base64');
    const form = new FormData();
    form.set('access_key', key);
    form.set('data_type', 'audio');
    form.set('signature_version', '1');
    form.set('signature', sign);
    form.set('sample_bytes', String(bytes.length));
    form.set('timestamp', timestamp);
    form.set('sample', new Blob([new Uint8Array(bytes)], { type: 'audio/mpeg' }), 'sample.mp3');
    const res = await fetch(`https://${host}/v1/identify`, { method: 'POST', body: form, signal: AbortSignal.timeout(20000) });
    if (!res.ok) return null;
    const j = (await res.json()) as any;
    const music = j?.metadata?.music?.[0];
    if (!music) return null;
    return {
      title: String(music.title || ''),
      artists: (music.artists || []).map((a: any) => String(a?.name || '')).filter(Boolean).join(' / '),
      album: String(music.album?.name || ''),
      externalId: String(music.acrid || ''),
      provider: 'acrcloud',
      score: Math.round(Number(music.score || 0)),
    };
  } catch {
    return null;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------------ 入口 ------------------------------ */

/**
 * 某一首曲目可用的本地音频文件：显式本地导入（`tracks.local_path`）优先，
 * 其次是 5GB 音频缓存池里已经抓下来的那份。都没有 → null（这行没法识曲）。
 */
export function audioFileForTrack(db: import('./db.ts').Db, ti: number): { file: string; via: 'local' | 'blob' } | null {
  try {
    const row = db.prepare(`SELECT local_path FROM tracks WHERE ti = ?`).get(ti) as { local_path?: string | null } | undefined;
    const p = String(row?.local_path || '').trim();
    if (p) return { file: p, via: 'local' };
    const blob = cachedBlob(db, ti);
    if (blob) return { file: blob.file, via: 'blob' };
    return null;
  } catch {
    return null;
  }
}

/** 对一个音频文件做识曲；未配置 provider / 没 ffmpeg / 识别不到 → null（调用方当「没结果」） */
export async function recognizeFile(file: string): Promise<Recognition | null> {
  if (!file) return null;
  const st = await recognizerState();
  if (!st.ready) return null;
  const acr = st.acrcloud ? await viaAcrCloud(file) : null;
  if (acr && acr.title) return acr;
  const aid = st.acoustid ? await viaAcoustId(file) : null;
  if (aid && aid.title) return aid;
  return null;
}
