/**
 * 本地曲库：文件夹扫描 + 标签读取 + 入库。
 *
 * 只做「读」：扫目录、读文件头里的标题/艺人/专辑/时长，然后把它写成 tracks 里的一行，
 * 音源由 /api/local-audio/:ti 直接从磁盘按 Range 吐给浏览器（见 server.ts）。
 *
 * 标签解析不引第三方依赖（这个数据服务要保持零运行时依赖），只覆盖最常见的四种容器：
 *   MP3/ID3v2（TIT2/TPE1/TALB/TLEN）、FLAC（STREAMINFO + VORBIS_COMMENT）、
 *   MP4/M4A（mvhd + ilst ©nam/©ART/©alb）、OGG（vorbis comment）。
 * 解析不出来就退回文件名「艺人 - 曲名」，再不行整条文件名当曲名 —— 绝不丢文件。
 */
import { readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { echoHue, nowLocal } from './repo.ts';
import { bindSingleSourceInPlaylist, claimImportedPlaylist, isRemoved, setOrigin } from './playlistops.ts';
import { attachLocalPath, buildMetaIndex, findMergeTarget, metaKeyOf } from './trackmerge.ts';
import { hasEmbeddedCover } from './embeddedcover.ts';
import { cleanMetaOf } from './clean.ts';
import { detectInstrumental } from './instrumental.ts';
import { detectLanguage } from './langdet.ts';
import { rebuildTrackTags } from './tagdim.ts';

export const AUDIO_EXT = new Set(['.mp3', '.flac', '.m4a', '.m4b', '.aac', '.wav', '.ogg', '.oga', '.opus', '.wma', '.ape', '.aiff', '.aif']);

export interface LocalMeta {
  title: string;
  artist: string;
  album: string;
  /** 秒；0 表示没算出来（播放时以 <audio> 的真实时长为准） */
  duration: number;
}

export interface LocalFile extends LocalMeta {
  path: string;
  size: number;
  /** 文件最后修改时间（建索引时按它增量跳过未变文件） */
  mtimeMs: number;
}

/* ------------------------------- 标签解析 ------------------------------- */

function textOf(buf: Buffer, enc: number): string {
  let s: string;
  if (enc === 1) {
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
      const evenLen = (buf.length - 2) & ~1;
      const swapped = Buffer.from(buf.subarray(2, 2 + evenLen));
      swapped.swap16();
      s = swapped.toString('utf16le');
    } else {
      const slice = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe ? buf.subarray(2) : buf;
      s = slice.subarray(0, slice.length & ~1).toString('utf16le');
    }
  } else if (enc === 2) {
    // UTF-16BE：奇数尾部截齐偶数再 swap16，防 RangeError
    const evenLen = buf.length & ~1;
    const swapped = Buffer.from(buf.subarray(0, evenLen));
    swapped.swap16();
    s = swapped.toString('utf16le');
  } else if (enc === 3) s = buf.toString('utf8');
  else s = buf.toString('latin1');
  // 去掉 BOM 与结尾的 \0
  return s.replace(/^\uFEFF/, '').replace(/\u0000+$/g, '').trim();
}

function id3v2(buf: Buffer): { meta: Partial<LocalMeta>; tagSize: number } {
  const out: Partial<LocalMeta> = {};
  if (buf.length < 10 || buf.toString('latin1', 0, 3) !== 'ID3') return { meta: out, tagSize: 0 };
  const ver = buf[3];
  const flags = buf[5];
  const size = (buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9];
  const end = Math.min(buf.length, 10 + size);
  let p = 10;
  // v2.3/2.4 的扩展头（v2.4 的 size 是 synchsafe）
  if ((flags & 0x40) && p + 4 <= end) {
    const extSize = ver >= 4 ? (buf[p] << 21) | (buf[p + 1] << 14) | (buf[p + 2] << 7) | buf[p + 3] : buf.readUInt32BE(p);
    p += ver >= 4 ? extSize : extSize + 4;
  }
  const idLen = ver === 2 ? 3 : 4;
  const headLen = ver === 2 ? 6 : 10;
  while (p + headLen <= end) {
    const id = buf.toString('latin1', p, p + idLen);
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
    const fsize =
      ver === 2
        ? (buf[p + 3] << 16) | (buf[p + 4] << 8) | buf[p + 5]
        : ver >= 4
          ? (buf[p + 4] << 21) | (buf[p + 5] << 14) | (buf[p + 6] << 7) | buf[p + 7]
          : buf.readUInt32BE(p + 4);
    const body = p + headLen;
    if (body + fsize > end || fsize <= 0) break;
    const enc = buf[body];
    const payload = buf.subarray(body + 1, body + fsize);
    if (id === 'TIT2' || id === 'TT2') out.title = textOf(payload, enc);
    else if (id === 'TPE1' || id === 'TP1') out.artist = textOf(payload, enc);
    else if (id === 'TALB' || id === 'TAL') out.album = textOf(payload, enc);
    else if (id === 'TLEN' || id === 'TLE') {
      const ms = Number(textOf(payload, enc));
      if (Number.isFinite(ms) && ms > 0) out.duration = Math.round(ms / 1000);
    }
    p = body + fsize;
  }
  return { meta: out, tagSize: 10 + size };
}

/** MP3 无 TLEN 时按第一帧的码率估算（CBR 足够近似，VBR 会偏，但比 0 好） */
function mp3Estimate(buf: Buffer, fileSize: number, from: number): number {
  for (let i = from; i < Math.min(buf.length - 4, from + 200_000); i++) {
    if (buf[i] !== 0xff || (buf[i + 1] & 0xe0) !== 0xe0) continue;
    const b1 = buf[i + 1];
    const b2 = buf[i + 2];
    const version = (b1 >> 3) & 0x03; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
    const layer = (b1 >> 1) & 0x03;
    const brIdx = (b2 >> 4) & 0x0f;
    if (layer === 0 || brIdx === 0 || brIdx === 15) continue;
    const table =
      version === 3
        ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
        : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
    const kbps = table[brIdx];
    if (!kbps) continue;
    return Math.round((fileSize * 8) / (kbps * 1000));
  }
  return 0;
}

function flacMeta(buf: Buffer): Partial<LocalMeta> {
  const out: Partial<LocalMeta> = {};
  if (buf.toString('latin1', 0, 4) !== 'fLaC') return out;
  let p = 4;
  let sampleRate = 0;
  let totalSamples = 0;
  while (p + 4 <= buf.length) {
    const head = buf[p];
    const type = head & 0x7f;
    const last = (head & 0x80) !== 0;
    const len = (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3];
    const body = p + 4;
    if (body + len > buf.length) break;
    if (type === 0 && len >= 18) {
      const b = buf.subarray(body, body + 18);
      sampleRate = (b[10] << 12) | (b[11] << 4) | (b[12] >> 4);
      totalSamples = (b[13] & 0x0f) * 2 ** 32 + b.readUInt32BE(14);
    } else if (type === 4) {
      // VORBIS_COMMENT：vendor 长度 + vendor + 条目数 + 每条 [长度 + "KEY=value"]
      const blockEnd = body + len;
      let q = body;
      if (q + 4 > blockEnd) break;
      const vlen = buf.readUInt32LE(q);
      q += 4 + vlen;
      if (q + 4 > blockEnd) break;
      const n = buf.readUInt32LE(q);
      q += 4;
      for (let i = 0; i < n && q + 4 <= blockEnd; i++) {
        const clen = buf.readUInt32LE(q);
        q += 4;
        if (q + clen > blockEnd) break;
        const entry = buf.toString('utf8', q, q + clen);
        q += clen;
        const eq = entry.indexOf('=');
        if (eq < 0) continue;
        const k = entry.slice(0, eq).toUpperCase();
        const v = entry.slice(eq + 1).trim();
        if (k === 'TITLE' && !out.title) out.title = v;
        else if (k === 'ARTIST' && !out.artist) out.artist = v;
        else if (k === 'ALBUM' && !out.album) out.album = v;
      }
    }
    p = body + len;
    if (last) break;
  }
  if (sampleRate > 0 && totalSamples > 0) out.duration = Math.round(totalSamples / sampleRate);
  return out;
}

function mp4Meta(buf: Buffer): Partial<LocalMeta> {
  const out: Partial<LocalMeta> = {};
  // 在头部若干 KB 里找 mvhd（时长）与 ilst 里的 ©nam/©ART/©alb
  const mv = buf.indexOf('mvhd');
  if (mv >= 4 && mv + 24 <= buf.length) {
    const ver = buf[mv + 4];
    if (ver === 0 && mv + 24 <= buf.length) {
      const timescale = buf.readUInt32BE(mv + 16);
      const dur = buf.readUInt32BE(mv + 20);
      if (timescale > 0 && dur > 0) out.duration = Math.round(dur / timescale);
    } else if (ver === 1 && mv + 36 <= buf.length) {
      const timescale = buf.readUInt32BE(mv + 24);
      const dur = Number(buf.readBigUInt64BE(mv + 28));
      if (timescale > 0 && dur > 0) out.duration = Math.round(dur / timescale);
    }
  }
  const atom = (name: string): string => {
    const key = Buffer.from(name, 'latin1');
    const at = buf.indexOf(key);
    if (at < 0) return '';
    // MP4 ilst data atom 布局：[4B boxSize][4B 'data'][4B typeIndicator(1=UTF-8)][4B locale(0)][payload]
    const data = buf.indexOf('data', at + 4);
    if (data < 4 || data - at > 64 || data + 12 > buf.length) return '';
    const boxSize = buf.readUInt32BE(data - 4);
    const payloadLen = boxSize - 16;
    const start = data + 12;
    if (payloadLen <= 0 || start + payloadLen > buf.length) return '';
    return buf.toString('utf8', start, start + payloadLen).replace(/\u0000+$/g, '').trim();
  };
  out.title = atom('\u00a9nam');
  out.artist = atom('\u00a9ART') || atom('\u00a9art');
  out.album = atom('\u00a9alb');
  return out;
}

function oggMeta(buf: Buffer): Partial<LocalMeta> {
  const out: Partial<LocalMeta> = {};
  // 直接定位评论包魔数 "\x03vorbis"（以前找 "vorbis" 永远命中开头的 "\x01vorbis" 识别包）
  const marker = Buffer.from('\x03vorbis', 'latin1');
  const at = buf.indexOf(marker);
  if (at < 0) return out;
  let q = at + marker.length;
  if (q + 4 > buf.length) return out;
  const vlen = buf.readUInt32LE(q);
  q += 4 + vlen;
  if (q + 4 > buf.length) return out;
  const n = buf.readUInt32LE(q);
  q += 4;
  for (let i = 0; i < n && q + 4 <= buf.length; i++) {
    const clen = buf.readUInt32LE(q);
    q += 4;
    if (q + clen > buf.length) break;
    const entry = buf.toString('utf8', q, q + clen);
    q += clen;
    const eq = entry.indexOf('=');
    if (eq < 0) continue;
    const k = entry.slice(0, eq).toUpperCase();
    const v = entry.slice(eq + 1).trim();
    if (k === 'TITLE' && !out.title) out.title = v;
    else if (k === 'ARTIST' && !out.artist) out.artist = v;
    else if (k === 'ALBUM' && !out.album) out.album = v;
  }
  return out;
}

/** WAV/AIFF：时长 = data 段字节数 / 每秒字节数（头部就能算，不用整段读） */
function wavMeta(buf: Buffer): Partial<LocalMeta> {
  const isRiff = buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE';
  if (!isRiff) return {};
  let p = 12;
  let byteRate = 0;
  while (p + 8 <= buf.length) {
    const id = buf.toString('latin1', p, p + 4);
    const size = buf.readUInt32LE(p + 4);
    if (id === 'fmt ' && p + 20 <= buf.length) byteRate = buf.readUInt32LE(p + 16);
    else if (id === 'data') {
      // 流式录音会把 size 写成 0xFFFFFFFF，这种情况算不出时长，交给播放时读元数据
      if (byteRate > 0 && size > 0 && size !== 0xffffffff) {
        return { duration: Math.round(size / byteRate) };
      }
      return {};
    }
    if (size === 0xffffffff || size <= 0) break;
    p += 8 + size + (size % 2);
  }
  return {};
}

/** 「01 - 艺人 - 曲名」「艺人 - 曲名」「曲名」→ 结构化 */
function fromFileName(file: string): { title: string; artist: string } {
  const raw = basename(file, extname(file)).replace(/[_]+/g, ' ').trim();
  const noTrack = raw.replace(/^\s*\d{1,3}\s*[-.、)]\s*/, '').trim() || raw;
  const parts = noTrack.split(/\s+-\s+|\s+–\s+|\s+—\s+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length >= 2) return { artist: parts[0], title: parts.slice(1).join(' - ') };
  return { artist: '未知艺人', title: noTrack };
}

/** 读一个音频文件的头部并解析出标签（头部最多读 512KB，缩略图帧常在 tag 尾部但这里不需要） */
export function readLocalMeta(file: string): LocalMeta {
  let buf: Buffer;
  const fd = openSync(file, 'r');
  try {
    const size = statSync(file).size;
    const cap = Math.min(size, 512 * 1024);
    buf = Buffer.alloc(cap);
    readSync(fd, buf, 0, cap, 0);
    const ext = extname(file).toLowerCase();
    let meta: Partial<LocalMeta> = {};
    if (ext === '.mp3') {
      const r = id3v2(buf);
      meta = r.meta;
      if (!meta.duration) meta.duration = mp3Estimate(buf, size, r.tagSize);
    } else if (ext === '.flac') meta = flacMeta(buf);
    else if (ext === '.wav') meta = wavMeta(buf);
    else if (ext === '.m4a' || ext === '.m4b' || ext === '.mp4') meta = mp4Meta(buf);
    else if (ext === '.ogg' || ext === '.oga' || ext === '.opus') meta = oggMeta(buf);
    const guess = fromFileName(file);
    return {
      title: (meta.title || guess.title || basename(file)).slice(0, 200),
      artist: (meta.artist || guess.artist || '未知艺人').slice(0, 120),
      album: (meta.album || '').slice(0, 120),
      duration: meta.duration && meta.duration > 0 ? Math.min(meta.duration, 24 * 3600) : 0,
    };
  } finally {
    closeSync(fd);
  }
}

/* ------------------------------- 目录扫描 ------------------------------- */

export interface ScanResult {
  dir: string;
  files: LocalFile[];
  /** 命中的音频文件总数（含因上限被截掉的） */
  found: number;
  truncated: boolean;
}

/** 递归扫一个目录里的音频文件（跳过隐藏目录与 node_modules 这类明显不是曲库的目录）
 *
 * 两个硬上限（visited / 时间）是必须的：用户完全可能点到一个根目录（D:\、C:\Users），
 * 那里几乎没有音频文件，光靠「找到 3000 首就停」会一直走到底，把整个数据服务同步表卡死。
 * 建索引时可以放宽上限（maxMs / maxEntries），预览和导入保持默认。
 * 每 256 个目录项让一次事件循环，后台扫 D:\MUSIC 这类大盘不会把 HTTP 接口卡死。
 */
export async function scanFolder(dir: string, max = 3000, maxMs = 8_000, maxEntries = 60_000): Promise<ScanResult> {
  const root = resolve(dir);
  let st;
  try {
    st = statSync(root);
  } catch {
    throw new Error(`文件夹不存在或没有访问权限：${root}`);
  }
  if (!st.isDirectory()) throw new Error(`不是一个文件夹：${root}`);
  const files: LocalFile[] = [];
  let found = 0;
  let truncated = false;
  const skip = new Set(['node_modules', '$recycle.bin', 'system volume information', '.git', '.cache', 'windows', 'appdata', 'program files', 'program files (x86)']);
  const MAX_ENTRIES = maxEntries;
  const MAX_MS = maxMs;
  const t0 = Date.now();
  let visited = 0;

  const walk = async (cur: string, depth: number): Promise<void> => {
    if (truncated || depth > 6) return;
    if (visited > MAX_ENTRIES || Date.now() - t0 > MAX_MS) {
      truncated = true;
      return;
    }
    let entries: unknown[] = [];
    try {
      entries = readdirSync(cur, { withFileTypes: true }) as unknown[];
    } catch {
      return; // 没权限的目录直接跳过，别让整次导入挂掉
    }
    for (const raw of entries as Array<{ name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }>) {
      if (truncated) return;
      if (++visited % 256 === 0) await sleep(0); // 让事件循环，避免大盘扫描卡死 HTTP
      if (visited > MAX_ENTRIES || Date.now() - t0 > MAX_MS) {
        truncated = true;
        return;
      }
      const name = raw.name;
      if (name.startsWith('.') || skip.has(name.toLowerCase())) continue;
      // 符号链接/目录联接可能成环，直接不跟
      if (raw.isSymbolicLink()) continue;
      const full = join(cur, name);
      if (raw.isDirectory()) {
        await walk(full, depth + 1);
        continue;
      }
      if (!raw.isFile()) continue;
      if (!AUDIO_EXT.has(extname(name).toLowerCase())) continue;
      found++;
      if (files.length >= max) {
        truncated = true;
        return;
      }
      try {
        const stFile = statSync(full);
        files.push({ path: full, size: stFile.size, mtimeMs: stFile.mtimeMs, ...readLocalMeta(full) });
      } catch {
        /* 单个文件读失败就跳过 */
      }
    }
  };

  await walk(root, 0);
  // 有曲目编号的文件名按名字排，和资源管理器里看到的一致
  files.sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));
  return { dir: root, files, found, truncated };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/* ------------------------------- 入库 ------------------------------- */

export interface FolderPreview {
  path: string;
  name: string;
  /** 能被导入的音频文件数（扫到上限会被截断，truncated=true） */
  files: number;
  truncated: boolean;
  /** 其中已经在库里的（重复导入不会重复建曲目） */
  reused: number;
  /** 前几首「曲名 - 艺人」，弹窗给用户看一眼识别对不对 */
  sample: string[];
}

/** 只扫不入库：弹窗上先告诉用户「这个文件夹里找到 N 首、其中 M 首已导入」 */
export async function previewFolder(db: Db, dir: string): Promise<FolderPreview> {
  const scan = await scanFolder(dir);
  const existing = new Set(
    (
      db.prepare(`SELECT local_path FROM tracks WHERE local_path IS NOT NULL AND local_path <> ''`).all() as Array<{
        local_path: string;
      }>
    ).map((r) => r.local_path.toLowerCase())
  );
  return {
    path: scan.dir,
    name: basename(scan.dir) || '本地歌单',
    files: scan.files.length,
    truncated: scan.truncated,
    reused: scan.files.filter((f) => existing.has(f.path.toLowerCase())).length,
    sample: scan.files.slice(0, 5).map((f) => `${f.title} - ${f.artist}`),
  };
}

export interface ImportFolderResult {
  id: number;
  name: string;
  tracks: number;
  added: number;
  reused: number;
  /** 并进了库里已有的曲目（先外部导入的那行，这次只补 local_path；不新增行） */
  mergedTracks: number;
  found: number;
  truncated: boolean;
  skipped: number;
  /** 并进了已有的那张歌单（同一个文件夹重复导入），没有新建 */
  merged: boolean;
  /** 你之前从这个歌单移出/删掉过、这次按墓碑跳过没加回来的首数 */
  removedSkipped: number;
  /** 已经在歌单里、这次跳过没重复加的首数 */
  existingSkipped: number;
  /** 认领了库里同名但还没登记上游身份的老歌单 */
  adopted: boolean;
}

/**
 * 把一个文件夹写成一个歌单。
 * 已导入过的文件（tracks.local_path 相同）直接复用原来的 ti。
 *
 * 同一个文件夹（按绝对路径认）再导一次时**不新建歌单**：上游身份记在
 * `playlist_origin(folder, path:…)`，这次并进那张歌单，只追加新增的文件；
 * 用户移出过的文件（墓碑）保持移出，不会因为重扫一遍又冒回来。
 * 传 scan 可复用 previewFolder 已经扫好的结果，省一次全量扫描。
 */
export async function importFolder(
  db: Db,
  dir: string,
  name?: string,
  scanned?: ScanResult,
  calibrated?: Record<string, { artist: string; album: string }>
): Promise<ImportFolderResult> {
  const scan = scanned ?? (await scanFolder(dir));
  if (!scan.files.length) throw new Error(`这个文件夹里没有可导入的音频文件：${scan.dir}`);
  const folderName = name?.trim() || basename(scan.dir) || '本地歌单';
  const normPath = (p: string) => p.toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '');
  const extId = `path:${normPath(scan.dir)}`;

  let added = 0;
  let reused = 0;
  /** 并进了库里已有的曲目（先外部导入那行，只补 local_path） */
  let mergedTracks = 0;
  let skipped = 0;
  let removedSkipped = 0;
  let existingSkipped = 0;
  let pid = 0;
  let claimTitle = folderName;
  let claimCreated = false;
  let claimAdopted = false;
  const addedTis: number[] = [];

  const insTrack = db.prepare(
    `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, local_path, clean_title, clean_artist, is_instrumental, language, language_src)
     VALUES (?, '', ?, ?, ?, ?, '', ?, '[]', 0, NULL, ?, ?, ?, ?, ?, 'auto')`
  );

  tx(db, () => {
    const existing = new Map<string, number>();
    (
      db.prepare(`SELECT ti, local_path FROM tracks WHERE local_path IS NOT NULL AND local_path <> ''`).all() as Array<{
        ti: number;
        local_path: string;
      }>
    ).forEach((r) => existing.set(r.local_path.toLowerCase(), r.ti));

    const claim = claimImportedPlaylist(db, {
      source: 'folder',
      extId,
      title: folderName,
      description: `本地文件夹 · ${scan.dir}\n导入于 ${nowLocal()}`,
      probeSize: scan.files.length,
      probe: (candPid) => {
        const tis = new Set(
          (db.prepare(`SELECT ti FROM playlist_tracks WHERE playlist_id = ?`).all(candPid) as Array<{ ti: number }>).map((r) => r.ti)
        );
        let hit = 0;
        for (const f of scan.files) {
          const ti = existing.get(f.path.toLowerCase());
          if (ti !== undefined && tis.has(ti)) hit += 1;
        }
        return hit;
      },
    });
    pid = claim.playlistId;
    claimTitle = claim.title || folderName;
    claimCreated = claim.created;
    claimAdopted = claim.adopted;

    const inPlaylist = new Set(
      (
        db.prepare(`SELECT ti FROM playlist_tracks WHERE playlist_id = ?`).all(pid) as Array<{ ti: number }>
      ).map((r) => r.ti)
    );

    let nextTi = Number(
      (db.prepare(`SELECT COALESCE(MAX(ti), -1) + 1 AS n FROM tracks`).get() as { n: number }).n ?? 0
    );
    const metaIndex = buildMetaIndex(db);

    for (const f of scan.files) {
      const key = f.path.toLowerCase();
      if (isRemoved(db, pid, { title: f.title, artist: f.artist, extId: `path:${normPath(f.path)}` })) {
        removedSkipped++;
        continue;
      }
      const hit = existing.get(key);
      if (hit !== undefined && inPlaylist.has(hit)) {
        existingSkipped++;
        continue;
      }
      let ti: number;
      if (hit !== undefined) {
        reused++;
        ti = hit;
      } else {
        const cal = calibrated ? (calibrated[f.path] ?? calibrated[key]) : undefined;
        const title = f.title;
        const artist = cal?.artist ?? f.artist;
        const target = findMergeTarget(metaIndex, title, artist, f.duration, 'local-import');
        if (target && attachLocalToTrack(db, target.ti, f.path)) {
          target.local_path = f.path;
          mergedTracks++;
          ti = target.ti;
        } else if (target && target.local_path) {
          reused++;
          ti = target.ti;
        } else {
          try {
            const clean = cleanMetaOf(title, artist);
            const isInst = detectInstrumental({ title }) ? 1 : 0;
            const lang = detectLanguage({ title, artist, instrumental: Boolean(isInst) }).lang;
            insTrack.run(
              nextTi,
              title,
              artist,
              cal?.album ?? f.album,
              Math.max(0, Math.round(f.duration)),
              echoHue(`${title}${artist}`),
              f.path,
              clean.cleanTitle,
              clean.cleanArtist,
              isInst,
              lang
            );
            ti = nextTi;
            existing.set(key, nextTi);
            const mk = metaKeyOf(title, artist);
            if (mk) {
              const arr = metaIndex.get(mk) ?? [];
              arr.push({ ti: nextTi, id: '', local_path: f.path, duration: Math.max(0, Math.round(f.duration)) });
              metaIndex.set(mk, arr);
            }
            addedTis.push(nextTi);
            nextTi++;
            added++;
          } catch {
            skipped++;
            continue;
          }
        }
      }
      const bound = bindSingleSourceInPlaylist(db, pid, ti);
      inPlaylist.add(bound.ti);
      if (bound.deduped) existingSkipped++;
    }

    db.prepare(`UPDATE playlists SET updated_at = ? WHERE id = ?`).run(nowLocal(), pid);
    setOrigin(db, pid, 'folder', extId, claimTitle);
    db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('lastFolderImport', ?)`).run(scan.dir);
  });

  if (addedTis.length) {
    try {
      rebuildTrackTags(db, addedTis);
    } catch {
      /* 派生标签重建失败不影响导入 */
    }
  }

  return {
    id: pid,
    name: claimTitle,
    tracks: added + reused + mergedTracks,
    added,
    reused,
    mergedTracks,
    found: scan.found,
    truncated: scan.truncated,
    skipped,
    merged: !claimCreated,
    removedSkipped,
    existingSkipped,
    adopted: claimAdopted,
  };
}

/** 单曲文件路径（音源接口用） */
export function localPathOf(db: Db, ti: number): string | null {
  const r = db.prepare(`SELECT local_path FROM tracks WHERE ti = ?`).get(ti) as { local_path?: string } | undefined;
  const p = r?.local_path;
  return p && p.length ? p : null;
}

/**
 * 把本地文件挂到库里已有的那行（「先外部后本地」的合并路径）。
 *
 * 除了写 local_path，还要处理封面：文件自带内嵌封面时把库里那条在线封面清掉 ——
 * 否则列表读 `tracks.cover`（在线图）、播放页走 /api/cover/:ti（内嵌图），同一首歌两个封面。
 * 清空后两边都落到 /api/cover/:ti，按「本地优先」出图；本地没有内嵌封面时保留在线封面不动。
 */
export function attachLocalToTrack(db: Db, ti: number, path: string): boolean {
  if (!attachLocalPath(db, ti, path)) return false;
  try {
    if (hasEmbeddedCover(path)) db.prepare(`UPDATE tracks SET cover = '' WHERE ti = ? AND cover <> ''`).run(ti);
  } catch {
    /* 封面读不出来就保留原封面 */
  }
  return true;
}


