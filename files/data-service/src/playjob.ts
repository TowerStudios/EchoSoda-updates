/**
 * 播放任务单槽位（规格书 v2 第四节）：切歌就掐断上一首的一切
 *
 * 一个进程里同时只允许「一首歌」在解析/拉流/转码。新播放请求（或 `/api/playback/abort`）
 * 到来时，先把旧任务 abort 掉并清理它留下的东西：
 *   · AbortController → 所有内部 fetch 立刻断
 *   · 子进程（yt-dlp 等）→ 跨平台强杀进程树（Windows 下 child.kill 杀不到孙进程）
 *   · 5GB 缓存池的写流 / `.part` 临时文件 → destroy + 删掉，避免残留半截音频
 */
import { execFile, type ChildProcess } from 'node:child_process';
import type { WriteStream } from 'node:fs';
import { existsSync, unlinkSync } from 'node:fs';

export interface PlayJob {
  epoch: number;
  ti?: number;
  ac: AbortController;
  children: Set<ChildProcess>;
  streams: Set<WriteStream>;
  tempFiles: Set<string>;
}

let current: PlayJob | null = null;

/** 跨平台强杀进程树：Windows 用 taskkill /T，其它平台按进程组杀 */
export function killProcessTree(pid?: number): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    } else {
      process.kill(-pid, 'SIGKILL'); // spawn 时需要 detached: true 才自成进程组
    }
  } catch {
    /* 进程已退出则忽略 */
  }
}

function dispose(job: PlayJob, reason: string): void {
  try {
    job.ac.abort(reason);
  } catch {
    /* ignore */
  }
  for (const child of job.children) {
    try {
      killProcessTree(child.pid);
      child.kill();
    } catch {
      /* ignore */
    }
  }
  job.children.clear();
  for (const stream of job.streams) {
    try {
      stream.destroy();
    } catch {
      /* ignore */
    }
  }
  job.streams.clear();
  for (const file of job.tempFiles) {
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {
      /* ignore */
    }
  }
  job.tempFiles.clear();
}

/**
 * 开始一首歌的播放任务：无条件先掐掉上一首。
 * epoch 由前端带来（X-Play-Epoch 或 ?ep=）；没有就自增。
 * 同 epoch、或浏览器对同一曲目 ti 发出的并行 Range 探测请求不重复抢占（避免 <audio> 自杀断流）。
 */
export function beginPlayJob(epoch?: number, ti?: number): PlayJob {
  if (current && !current.ac.signal.aborted) {
    if (epoch !== undefined && epoch === current.epoch) return current;
    if (epoch === undefined && ti !== undefined && current.ti === ti) return current;
  }
  let lastEpoch = 0;
  if (current) {
    const prev = current;
    lastEpoch = prev.epoch;
    const childCount = prev.children.size;
    const streamCount = prev.streams.size;
    current = null;
    dispose(prev, 'TRACK_SWITCHED');
    console.log(`[data-service] 播放任务切换：中止 epoch=${prev.epoch}（子进程 ${childCount} / 写流 ${streamCount}）`);
  }
  const nextEpoch = epoch !== undefined ? epoch : lastEpoch + 1;
  current = { epoch: nextEpoch, ti, ac: new AbortController(), children: new Set(), streams: new Set(), tempFiles: new Set() };
  return current;
}

export function activePlayJob(): PlayJob | null {
  return current;
}

/** 前端 `POST /api/playback/abort` 走这里 */
export function abortActivePlayback(reason = 'CLIENT_ABORT'): void {
  if (!current) return;
  const job = current;
  current = null;
  dispose(job, reason);
}

/** 把子进程登记进当前任务（切歌时会被一起杀掉） */
export function trackChild(child: ChildProcess, job: PlayJob | null = current): void {
  if (!job || !child.pid) return;
  job.children.add(child);
  child.once('exit', () => job.children.delete(child));
}

/** 登记一个正在写入缓存的写流 + 它的临时文件 */
export function trackWriter(stream: WriteStream, tempFile?: string, job: PlayJob | null = current): void {
  if (!job) return;
  job.streams.add(stream);
  if (tempFile) job.tempFiles.add(tempFile);
  stream.once('close', () => {
    job.streams.delete(stream);
    if (tempFile) job.tempFiles.delete(tempFile);
  });
}

/** 任务被切掉时抛这个（上层静默忽略，不当成「解析失败」） */
export class PlaybackAborted extends Error {
  constructor(reason = 'TRACK_SWITCHED') {
    super(reason);
    this.name = 'PlaybackAborted';
  }
}

export function aborted(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted);
}
