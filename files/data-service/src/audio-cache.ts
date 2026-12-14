/**
 * 5GB 本地音频缓存池（规格书第四节）。
 *
 * 口径：
 *   · 任何在线音源（尤其 YouTube Music）**完整播放/缓冲完成**后，把音频体落盘到
 *     `data/audio-cache/`，并写一条索引（ti / sizeBytes / source / cachedAt）；
 *   · 下次同一 ti 直接走磁盘 + HTTP Range，0 流量、0ms 起播；
 *   · 硬上限 5GB（CACHE_LIMIT_BYTES）。满了就**暂停写入**（在线播放照常，不阻断听歌），
 *     并把 overflow 标成 true，双端常驻告警；后端不自动删旧缓存，等用户点「清空音频缓存」。
 *
 * 索引存在 SQLite（audio_blobs 表），文件在磁盘：库里只记路径与大小，删库不会留下野文件
 * 统计口径以**磁盘实际存在**为准（文件被手工删掉时自动清掉索引，避免占用虚高）。
 */
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  type WriteStream,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { Db } from './db.ts';
import { PKG_ROOT } from './db.ts';
import { nowLocal, RESOLVER_VERSION } from './repo.ts';
import { publishEvent } from './events.ts';

/** 硬上限：5GB */
export const CACHE_LIMIT_BYTES = 5 * 1024 * 1024 * 1024;

/** 小于这个体积的不缓存（试听残片 / 报错页伪装成音频） */
const MIN_BYTES = 256 * 1024;

export function audioCacheDir(): string {
  return process.env.ECHOSODA_AUDIO_CACHE ? resolve(process.env.ECHOSODA_AUDIO_CACHE) : resolve(PKG_ROOT, 'data', 'audio-cache');
}

function partDir(): string {
  return join(audioCacheDir(), '.part');
}

/** 只扫一遍磁盘：清理「库里有、盘上没」的脏索引，再算真实占用 */
export function cacheStats(db: Db): {
  usedBytes: number;
  limitBytes: number;
  fileCount: number;
  overflow: boolean;
  dir: string;
} {
  const dir = audioCacheDir();
  const rows = db.prepare(`SELECT ti, file, size FROM audio_blobs`).all() as Array<{ ti: number; file: string; size: number }>;
  let used = 0;
  let count = 0;
  const dead: number[] = [];
  for (const r of rows) {
    const abs = join(dir, r.file);
    if (!existsSync(abs)) {
      dead.push(r.ti);
      continue;
    }
    let size = r.size;
    try {
      size = statSync(abs).size;
    } catch {
      dead.push(r.ti);
      continue;
    }
    used += size;
    count += 1;
  }
  if (dead.length) {
    const del = db.prepare(`DELETE FROM audio_blobs WHERE ti = ?`);
    for (const ti of dead) del.run(ti);
  }
  return { usedBytes: used, limitBytes: CACHE_LIMIT_BYTES, fileCount: count, overflow: used >= CACHE_LIMIT_BYTES, dir };
}

export interface CachedBlob {
  ti: number;
  file: string;
  size: number;
  source: string;
  quality: string;
  mime: string;
  /** 落盘时的解析规则版本：小于当前 RESOLVER_VERSION 的音频体可能是错的版本，必须作废 */
  resolverVersion: number;
}

/** 命中本地缓存（文件必须真存在才认） */
export function cachedBlob(db: Db, ti: number): CachedBlob | null {
  const r = db
    .prepare(`SELECT ti, file, size, source, quality, mime, resolver_version FROM audio_blobs WHERE ti = ?`)
    .get(ti) as
    | { ti: number; file: string; size: number; source: string | null; quality: string | null; mime: string | null; resolver_version: number | null }
    | undefined;
  if (!r) return null;
  const abs = join(audioCacheDir(), r.file);
  if (!existsSync(abs)) {
    db.prepare(`DELETE FROM audio_blobs WHERE ti = ?`).run(ti);
    return null;
  }
  return {
    ti: r.ti,
    file: abs,
    size: existsSync(abs) ? statSync(abs).size : r.size,
    source: r.source || 'cache',
    quality: r.quality || '',
    mime: r.mime || 'audio/mp4',
    resolverVersion: Number(r.resolver_version || 0),
  };
}

/** 作废一条音频体缓存（索引 + 磁盘文件一起删）：规则升版重解析前调用 */
export function invalidateBlob(db: Db, ti: number): void {
  const r = db.prepare(`SELECT file FROM audio_blobs WHERE ti = ?`).get(ti) as { file: string } | undefined;
  db.prepare(`DELETE FROM audio_blobs WHERE ti = ?`).run(ti);
  if (!r?.file) return;
  try {
    unlinkSync(join(audioCacheDir(), r.file));
  } catch {
    /* 文件被占用就留着，下次 cacheStats 扫到「库里有盘上没」会自己清 */
  }
}

export interface CaptureMeta {
  ti: number;
  source: string;
  quality: string;
  mime: string;
  url: string;
  /** 上游声明的大小（有就用来提前判断会不会超 5GB） */
  expectedBytes?: number;
}

/** 正在落盘捕获的 ti 集合：防止同一首歌并发 Range 探测同时写两份 .part 造成孤儿文件 */
const activeCaptures = new Set<number>();

/**
 * 开始一次落盘捕获。返回 null 表示**这次不缓存**（溢出 / 空间不够 / 已经缓存过 / 正在捕获中）。
 * 调用方只要在收到上游数据时 push()，正常结束时 finish()，中途放弃 abort()。
 */
export function beginCapture(db: Db, meta: CaptureMeta): CaptureWriter | null {
  if (activeCaptures.has(meta.ti)) return null;
  const existing = cachedBlob(db, meta.ti);
  if (existing) {
    // 规则升版前抓下来的音频体可能是错的版本（八音盒 / 翻奏顶替原唱）：作废，本次重新抓
    if (existing.resolverVersion >= RESOLVER_VERSION) return null;
    invalidateBlob(db, meta.ti);
  }
  const stats = cacheStats(db);
  const want = Math.max(meta.expectedBytes || 0, MIN_BYTES);
  if (stats.usedBytes >= CACHE_LIMIT_BYTES || stats.usedBytes + want > CACHE_LIMIT_BYTES) {
    publishEvent({
      id: 'cache-overflow',
      type: 'cache.overflow',
      title: '音频缓存已满 5GB',
      subtitle: '暂停新缓存 · 点击清理',
      tone: 'warning',
      ttl: 0,
      payload: { usedBytes: stats.usedBytes, limitBytes: CACHE_LIMIT_BYTES },
    });
    return null;
  }
  mkdirSync(partDir(), { recursive: true });
  const tmp = join(partDir(), `${meta.ti}-${Date.now()}.part`);
  activeCaptures.add(meta.ti);
  return new CaptureWriter(db, meta, tmp);
}

export class CaptureWriter {
  private stream: WriteStream | null;
  private bytes = 0;
  private closed = false;
  private db: Db;
  private meta: CaptureMeta;
  private tmp: string;

  constructor(db: Db, meta: CaptureMeta, tmp: string) {
    this.db = db;
    this.meta = meta;
    this.tmp = tmp;
    this.stream = createWriteStream(this.tmp);
    this.stream.on('error', () => this.abort());
  }

  push(chunk: Buffer): void {
    if (this.closed || !this.stream) return;
    this.bytes += chunk.length;
    if (this.bytes > CACHE_LIMIT_BYTES) {
      this.abort();
      return;
    }
    this.stream.write(chunk);
  }

  /** 上游完整结束：校验完整性（防半截音频污染 5GB 池）+ 落盘 + 写索引 */
  finish(): void {
    if (this.closed || !this.stream) return;
    this.closed = true;
    const stream = this.stream;
    this.stream = null;
    stream.end(() => {
      try {
        const expected = this.meta.expectedBytes || 0;
        if (this.bytes < MIN_BYTES || (expected > 0 && this.bytes !== expected)) {
          try {
            unlinkSync(this.tmp);
          } catch {
            /* ignore */
          }
          return;
        }
        mkdirSync(audioCacheDir(), { recursive: true });
        const ext = extOf(this.meta.mime, this.meta.url);
        const name = `${this.meta.ti}-${Date.now().toString(36)}${ext}`;
        const dest = join(audioCacheDir(), name);
        // 清理该 ti 的旧磁盘文件避免孤儿堆积
        const prev = this.db.prepare(`SELECT file FROM audio_blobs WHERE ti = ?`).get(this.meta.ti) as { file?: string } | undefined;
        // rename 在 Windows 上跨目录同盘可以直接搬
        rmSync(dest, { force: true });
        renameInto(this.tmp, dest);
        this.db
          .prepare(
            `INSERT INTO audio_blobs (ti, file, size, source, quality, mime, url, resolver_version, cached_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(ti) DO UPDATE SET file = excluded.file, size = excluded.size, source = excluded.source,
               quality = excluded.quality, mime = excluded.mime, url = excluded.url,
               resolver_version = excluded.resolver_version, cached_at = excluded.cached_at`
          )
          .run(this.meta.ti, name, this.bytes, this.meta.source, this.meta.quality, this.meta.mime, this.meta.url, RESOLVER_VERSION, nowLocal());
        if (prev?.file && prev.file !== name) {
          try {
            unlinkSync(join(audioCacheDir(), prev.file));
          } catch {
            /* ignore */
          }
        }
      } catch {
        try {
          unlinkSync(this.tmp);
        } catch {
          /* 清不掉就留在 .part 里，下次清空缓存会一起删 */
        }
      } finally {
        activeCaptures.delete(this.meta.ti);
      }
    });
  }

  abort(): void {
    if (this.closed) return;
    this.closed = true;
    activeCaptures.delete(this.meta.ti);
    const stream = this.stream;
    this.stream = null;
    const unlinkTmp = (): void => {
      try {
        if (existsSync(this.tmp)) unlinkSync(this.tmp);
      } catch {
        /* ignore */
      }
    };
    if (stream) {
      // Windows 下必须等 WriteStream 句柄关闭后再删 .part，否则 EBUSY 残留孤儿文件
      stream.once('close', unlinkTmp);
      try {
        stream.destroy();
      } catch {
        unlinkTmp();
      }
    } else {
      unlinkTmp();
    }
  }
}

/** 清空缓存目录 + 索引，并把 overflow 复位（DELETE /api/cache/audio） */
export function clearAudioCache(db: Db): { removed: number; freedBytes: number } {
  const before = cacheStats(db);
  const dir = audioCacheDir();
  let removed = 0;
  try {
    for (const f of readdirSync(dir)) {
      const abs = join(dir, f);
      try {
        const st = statSync(abs);
        if (!st.isFile() || f.startsWith('.')) {
          // .part 临时目录整棵删
          if (st.isDirectory() && f === '.part') rmSync(abs, { recursive: true, force: true });
          continue;
        }
        rmSync(abs, { force: true });
        removed += 1;
      } catch {
        /* 被占用就跳过 */
      }
    }
  } catch {
    /* 目录不存在 */
  }
  db.prepare(`DELETE FROM audio_blobs`).run();
  publishEvent({
    id: 'cache-cleared',
    type: 'cache.cleared',
    title: '音频缓存已清空',
    subtitle: `释放 ${(before.usedBytes / 1024 / 1024 / 1024).toFixed(2)} GB`,
    tone: 'success',
    ttl: 2600,
    payload: { freedBytes: before.usedBytes, removed },
  });
  return { removed, freedBytes: before.usedBytes };
}

/* ------------------------------ 小工具 ------------------------------ */

function extOf(mime: string, url: string): string {
  const m = (mime || '').toLowerCase();
  if (m.includes('mpeg') || m.includes('mp3')) return '.mp3';
  if (m.includes('flac')) return '.flac';
  if (m.includes('ogg') || m.includes('opus')) return '.ogg';
  if (m.includes('wav')) return '.wav';
  if (m.includes('aac')) return '.aac';
  if (m.includes('webm')) return '.webm';
  if (m.includes('mp4') || m.includes('m4a')) return '.m4a';
  const guess = /\.(mp3|m4a|flac|ogg|opus|wav|aac|webm)(?:\?|$)/i.exec(url || '');
  return guess ? `.${guess[1].toLowerCase()}` : '.m4a';
}

/** 同盘 rename；跨盘（EXDEV，缓存目录被指到别的盘时）退化成 copyFileSync（不把整首音频塞进 JS 堆内存） */
function renameInto(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch {
    copyFileSync(from, to);
    try {
      unlinkSync(from);
    } catch {
      /* ignore */
    }
  }
}
