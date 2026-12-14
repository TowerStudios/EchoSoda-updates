/**
 * 本地音频内嵌封面（MP3 ID3v2 APIC / FLAC PICTURE / M4A covr）。
 *
 * 单独成模块的唯一原因：covers.ts（4 级封面链）和 platform-info.ts（封面回填）都要看这份数据，
 * 而 covers.ts 反过来 import 了 platform-info.ts —— 放一起就成环了。
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
/* ------------------------------ 内嵌封面（ID3 / FLAC / M4A） ------------------------------ */

export interface EmbeddedCover {
  buf: Buffer;
  mime: string;
}

function readHead(file: string, bytes: number, fromEnd = false): Buffer {
  const size = statSync(file).size;
  const len = Math.min(bytes, size);
  const buf = Buffer.alloc(len);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, buf, 0, len, fromEnd ? size - len : 0);
  } finally {
    closeSync(fd);
  }
  return buf;
}

/** MP3：ID3v2 APIC / PIC */
function mp3Cover(buf: Buffer): EmbeddedCover | null {
  if (buf.length < 10 || buf.toString('latin1', 0, 3) !== 'ID3') return null;
  const ver = buf[3];
  const flags = buf[5];
  const size = (buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9];
  const end = Math.min(buf.length, 10 + size);
  let p = 10;
  if (flags & 0x40) {
    const ext = ver >= 4 ? (buf[p] << 21) | (buf[p + 1] << 14) | (buf[p + 2] << 7) | buf[p + 3] : buf.readUInt32BE(p);
    p += ver >= 4 ? ext : ext + 4;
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
    if (id === 'APIC') {
      const enc = buf[body];
      let q = body + 1;
      // mime（latin1，\0 结尾；ID3v2.2 是 3 字节图片格式）
      let mime = 'image/jpeg';
      if (ver === 2) {
        const fmt = buf.toString('latin1', q, q + 3).toUpperCase();
        mime = fmt === 'PNG' ? 'image/png' : 'image/jpeg';
        q += 3;
      } else {
        let z = q;
        while (z < body + fsize && buf[z] !== 0) z++;
        mime = buf.toString('latin1', q, z) || 'image/jpeg';
        q = z + 1;
      }
      q += 1; // picture type
      // description：按编码 1/2 是 UTF-16（双字节 \0\0），否则单字节 \0
      if (enc === 1 || enc === 2) {
        while (q + 1 < body + fsize && !(buf[q] === 0 && buf[q + 1] === 0)) q += 2;
        q += 2;
      } else {
        while (q < body + fsize && buf[q] !== 0) q++;
        q += 1;
      }
      const data = buf.subarray(q, body + fsize);
      if (data.length > 1024) return { buf: Buffer.from(data), mime };
    }
    p = body + fsize;
  }
  return null;
}

/** FLAC：PICTURE(6) 元数据块 */
function flacCover(buf: Buffer): EmbeddedCover | null {
  if (buf.toString('latin1', 0, 4) !== 'fLaC') return null;
  let p = 4;
  while (p + 4 <= buf.length) {
    const head = buf[p];
    const type = head & 0x7f;
    const last = (head & 0x80) !== 0;
    const len = (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3];
    const body = p + 4;
    if (body + len > buf.length) break;
    if (type === 6 && len > 32) {
      let q = body + 4; // picture type
      const mimeLen = buf.readUInt32BE(q);
      q += 4;
      const mime = buf.toString('latin1', q, q + mimeLen) || 'image/jpeg';
      q += mimeLen;
      const descLen = buf.readUInt32BE(q);
      q += 4 + descLen + 16; // desc + w/h/depth/colors
      const dataLen = buf.readUInt32BE(q);
      q += 4;
      if (dataLen > 1024 && q + dataLen <= buf.length) return { buf: Buffer.from(buf.subarray(q, q + dataLen)), mime };
    }
    if (last) break;
    p = body + len;
  }
  return null;
}

/** 在 atom 树里找 covr（M4A/MP4） */
function findCovr(buf: Buffer, start: number, end: number, depth = 0): EmbeddedCover | null {
  if (depth > 6) return null;
  let p = start;
  while (p + 8 <= end) {
    const size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    if (size < 8 || p + size > end) break;
    if (type === 'covr') {
      let q = p + 8;
      while (q + 8 <= p + size) {
        const dsize = buf.readUInt32BE(q);
        const dtype = buf.toString('latin1', q + 4, q + 8);
        if (dsize < 8) break;
        if (dtype === 'data' && dsize > 16) {
          const flag = buf.readUInt32BE(q + 8) & 0x00ffffff;
          const data = buf.subarray(q + 16, q + dsize);
          if (data.length > 1024) {
            const mime = flag === 14 ? 'image/png' : flag === 13 ? 'image/jpeg' : 'image/jpeg';
            return { buf: Buffer.from(data), mime };
          }
        }
        q += dsize;
      }
    } else if (['moov', 'udta', 'meta', 'ilst', 'trak', 'mdia'].includes(type)) {
      const inner = type === 'meta' ? p + 12 : p + 8;
      const hit = findCovr(buf, inner, p + size, depth + 1);
      if (hit) return hit;
    }
    p += size;
  }
  return null;
}

/** 从音频文件里抽内嵌封面（失败返回 null，不影响播放） */
export function embeddedCover(file: string): EmbeddedCover | null {
  if (!existsSync(file)) return null;
  try {
    const ext = file.toLowerCase().slice(file.lastIndexOf('.'));
    // M4A 的 moov 常在文件尾部：先读头 2MB，找不到再扫尾 8MB
    if (ext === '.mp4' || ext === '.m4a' || ext === '.m4b') {
      const head = readHead(file, 2 * 1024 * 1024);
      const a = findCovr(head, 0, head.length);
      if (a) return a;
      const tail = readHead(file, 8 * 1024 * 1024, true);
      const b = findCovr(tail, 0, tail.length);
      if (b) return b;
      return null;
    }
    const buf = readHead(file, 4 * 1024 * 1024);
    if (ext === '.mp3') return mp3Cover(buf);
    if (ext === '.flac') return flacCover(buf);
    if (ext === '.ogg' || ext === '.oga' || ext === '.opus') {
      // Ogg 的封面是 base64 的 METADATA_BLOCK_PICTURE，宽图少，先不做
      return null;
    }
    return null;
  } catch {
    return null;
  }
}
/** 这个文件里到底有没有内嵌封面（回填跳过 / 合并时决定要不要清在线封面都靠它） */
export function hasEmbeddedCover(file: string): boolean {
  return embeddedCover(file) !== null;
}
