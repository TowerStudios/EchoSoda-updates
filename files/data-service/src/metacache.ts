/**
 * 元数据持久化目录（规格书增量补丁 · 边界 3）：`data/meta-cache/`
 *
 * 这里只放**小文件元数据**，和 5GB 音频池（`data/audio-cache/`）物理分家：
 *
 *   meta-cache/img/        封面图缓存（含「在线 1:1」「ID3 内嵌」「B 站 16:9」三种来源）
 *   meta-cache/lyrics/     歌词文本缓存（/api/lyric 与 /api/lyric/search 落盘）
 *   meta-cache/offsets.json 单曲歌词偏移量（offsetSec，播放页 -0.5s/+0.5s 的持久化）
 *
 * 铁律：`DELETE /api/cache/audio` 与「5GB 上限」**只碰 audio-cache**，
 * 这个目录里的封面 / 歌词 / 偏移量一个字节都不许动（验收项第 4 条）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { PKG_ROOT } from './db.ts';

export function metaCacheDir(): string {
  return process.env.ECHOSODA_META_CACHE ? resolve(process.env.ECHOSODA_META_CACHE) : resolve(PKG_ROOT, 'data', 'meta-cache');
}

export function metaImgDir(): string {
  return join(metaCacheDir(), 'img');
}

export function metaLyricDir(): string {
  return join(metaCacheDir(), 'lyrics');
}

export function offsetsFile(): string {
  return join(metaCacheDir(), 'offsets.json');
}

/** 建目录（清空用户数据重建 meta-cache 时用） */
export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function ensure(dir: string): void {
  ensureDir(dir);
}

/** 缓存键：kind + 若干段，内部再 sha1 成文件名 */
export function metaCacheKey(kind: string, parts: string[]): string {
  return `${kind}:${parts.join('\u0001')}`;
}

/* ------------------------------ 封面图缓存 ------------------------------ */

export interface ImgCacheHit {
  buf: Buffer;
  mime: string;
}

/** 封面缓存（自身也不设 5GB 上限，只做数量瘦身：最多 2000 张） */
export function readImgCache(key: string): ImgCacheHit | null {
  const dir = metaImgDir();
  const hash = createHash('sha1').update(key).digest('hex');
  const bin = join(dir, hash);
  const meta = join(dir, `${hash}.json`);
  try {
    if (!existsSync(bin) || !existsSync(meta)) return null;
    const j = JSON.parse(readFileSync(meta, 'utf8')) as { mime?: string };
    return { buf: readFileSync(bin), mime: j.mime || 'image/jpeg' };
  } catch {
    return null;
  }
}

export function writeImgCache(key: string, buf: Buffer, mime: string, source: string): void {
  const dir = metaImgDir();
  const hash = createHash('sha1').update(key).digest('hex');
  try {
    ensure(dir);
    writeFileSync(join(dir, hash), buf);
    writeFileSync(join(dir, `${hash}.json`), JSON.stringify({ mime, key, source, at: Date.now() }));
    pruneImgCache(2000);
  } catch {
    /* 缓存失败不影响出图 */
  }
}

export function pruneImgCache(keep = 2000): void {
  try {
    const dir = metaImgDir();
    const files = readdirSync(dir)
      .filter((f) => !f.endsWith('.json'))
      .map((f) => {
        const p = join(dir, f);
        try {
          const st = statSync(p);
          return { p, t: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { p: string; t: number } => x !== null);
    if (files.length <= keep) return;
    files.sort((a, b) => a.t - b.t);
    for (const f of files.slice(0, files.length - keep)) {
      try {
        unlinkSync(f.p);
        unlinkSync(`${f.p}.json`);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* 目录不存在 */
  }
}

/* ------------------------------ 歌词文本缓存 ------------------------------ */

export function readLyricCache(key: string): string | null {
  try {
    const p = join(metaLyricDir(), `${createHash('sha1').update(key).digest('hex')}.lrc`);
    return existsSync(p) ? readFileSync(p, 'utf8') : null;
  } catch {
    return null;
  }
}

export function writeLyricCache(key: string, text: string): void {
  try {
    ensure(metaLyricDir());
    writeFileSync(join(metaLyricDir(), `${createHash('sha1').update(key).digest('hex')}.lrc`), text, 'utf8');
  } catch {
    /* ignore */
  }
}

/* ------------------------------ 单曲歌词偏移 ------------------------------ */

type OffsetMap = Record<string, number>;

function readOffsets(): OffsetMap {
  try {
    const raw = readFileSync(offsetsFile(), 'utf8');
    const j = JSON.parse(raw) as unknown;
    if (!j || typeof j !== 'object') return {};
    const out: OffsetMap = {};
    for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = n;
    }
    return out;
  } catch {
    return {};
  }
}

export function getOffset(ti: number): number | null {
  const v = readOffsets()[String(ti)];
  return typeof v === 'number' ? v : null;
}

export function setOffset(ti: number, sec: number): void {
  const all = readOffsets();
  const v = Math.max(-10, Math.min(10, Number(sec) || 0));
  all[String(ti)] = v;
  try {
    ensure(metaCacheDir());
    writeFileSync(offsetsFile(), JSON.stringify(all, null, 2), 'utf8');
  } catch {
    /* ignore */
  }
}

export function allOffsets(): OffsetMap {
  return readOffsets();
}

/** 自检/诊断：这个目录里有什么（证明清空音频缓存没动它） */
export function metaCacheInventory(): { dir: string; img: number; lyrics: number; offsetCount: number } {
  const count = (d: string): number => {
    try {
      return readdirSync(d).filter((f) => !f.endsWith('.json')).length;
    } catch {
      return 0;
    }
  };
  return {
    dir: metaCacheDir(),
    img: count(metaImgDir()),
    lyrics: count(metaLyricDir()),
    offsetCount: Object.keys(readOffsets()).length,
  };
}
