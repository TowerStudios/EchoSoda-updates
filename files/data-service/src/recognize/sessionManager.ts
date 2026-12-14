/**
 * 识曲会话管理（规格书 §4「sessionManager」+ §5.3 主动中止）
 *
 * 规则：
 *   · **同时只允许 1 个活跃会话**；新 sessionId 进来立刻中止旧会话（含子进程与临时文件）；
 *   · 每个会话一个 AbortController：用户取消 / 关浮层 / 切歌 → `/api/recognize/abort` 或
 *     `req.on('close')` 触发，在途 HTTP 立刻断，派生的 ffmpeg 用 `killProcessTree` 强杀；
 *   · 临时文件只在自己的会话目录里，结束时整目录删除。
 */
import { rmSync } from 'node:fs';
import { killProcessTree } from '../playjob.ts';

export interface RecognizeSession {
  id: string;
  ac: AbortController;
  children: Set<number>;
  tmpDirs: Set<string>;
  startedAt: number;
  /** 上一次心跳（前端每轮上传即刷新），用于清理僵尸会话 */
  touchedAt: number;
}

const sessions = new Map<string, RecognizeSession>();
let currentId: string | null = null;

/** 新建（或复用）会话；新 id 会立刻抢占并中止旧会话 */
export function beginSession(id: string): RecognizeSession {
  const prev = currentId ? sessions.get(currentId) : null;
  if (prev && prev.id !== id) abortSession(prev.id, 'SUPERSEDED');
  const exist = sessions.get(id);
  if (exist) {
    exist.touchedAt = Date.now();
    return exist;
  }
  const s: RecognizeSession = {
    id,
    ac: new AbortController(),
    children: new Set(),
    tmpDirs: new Set(),
    startedAt: Date.now(),
    touchedAt: Date.now(),
  };
  sessions.set(id, s);
  currentId = id;
  return s;
}

export function getSession(id: string | undefined | null): RecognizeSession | null {
  if (!id) return null;
  return sessions.get(id) ?? null;
}

/** 登记子进程（ffmpeg 等），会话中止时会被强杀 */
export function registerChild(id: string, pid: number | undefined): void {
  if (!pid) return;
  sessions.get(id)?.children.add(pid);
}

/** 登记临时目录，会话结束时删掉 */
export function registerTmpDir(id: string, dir: string): void {
  sessions.get(id)?.tmpDirs.add(dir);
}

function cleanup(s: RecognizeSession): void {
  for (const pid of s.children) {
    try {
      killProcessTree(pid);
    } catch {
      /* 已经退出 */
    }
  }
  s.children.clear();
  for (const dir of s.tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 被占用就交给系统临时目录自己清 */
    }
  }
  s.tmpDirs.clear();
}

/** 中止会话：abort 在途请求 + 强杀子进程 + 删临时文件 */
export function abortSession(id: string, reason = 'ABORTED'): boolean {
  const s = sessions.get(id);
  if (!s) return false;
  try {
    s.ac.abort(reason);
  } catch {
    /* 已经 abort */
  }
  cleanup(s);
  sessions.delete(id);
  if (currentId === id) currentId = null;
  return true;
}

/** 中止全部在途会话（body 不带 sessionId 时用） */
export function abortAll(): number {
  let n = 0;
  for (const id of [...sessions.keys()]) if (abortSession(id)) n += 1;
  return n;
}

/** 正常结束（结果已返回）：只清理临时文件，不动 abort 状态 */
export function endSession(id: string): void {
  const s = sessions.get(id);
  if (!s) return;
  cleanup(s);
  sessions.delete(id);
  if (currentId === id) currentId = null;
}

/** 会话状态（/api/recognize/status 用） */
export function sessionSnapshot(): Array<{ id: string; ageMs: number; children: number; tmpDirs: number }> {
  return [...sessions.values()].map((s) => ({
    id: s.id,
    ageMs: Date.now() - s.startedAt,
    children: s.children.size,
    tmpDirs: s.tmpDirs.size,
  }));
}

/** 僵尸会话回收：超过 60s 没有任何一轮上传的会话直接清掉 */
export function sweepStale(maxAgeMs = 60_000): number {
  let n = 0;
  for (const s of [...sessions.values()]) {
    if (Date.now() - s.touchedAt > maxAgeMs) {
      abortSession(s.id, 'STALE');
      n += 1;
    }
  }
  return n;
}
