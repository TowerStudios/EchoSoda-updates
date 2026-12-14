/**
 * WAV 解析 / 重采样（规格书 §3.1「一源双吃」）
 *
 * 前端上传的统一格式是 **16kHz / 16-bit / Mono PCM 封装的 WAV**。
 *   · 给 Shazam：跳过 44 字节头就是原生 `s16le` 采样流，直接喂指纹生成器；
 *   · 给网易云 afp.wasm：实测该 WASM **只接受 48kHz** mono float（传 8k 会抛
 *     `sampleRate is not 48000Hz`），所以这里按 48kHz 线性插值重采样后转 Float32。
 */

export interface ParsedWav {
  pcm: Int16Array;
  sampleRate: number;
  channels: number;
  durationSec: number;
}

/** 解析 RIFF/WAVE（按 chunk 遍历，不假设 44 字节头固定） */
export function parseWav(buf: Buffer): ParsedWav {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是合法的 WAV（缺 RIFF/WAVE 头）');
  }
  let pos = 12;
  let sampleRate = 16000;
  let channels = 1;
  let bits = 16;
  let fmtFound = false;
  let data: Buffer | null = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(body + 2) || 1;
      sampleRate = buf.readUInt32LE(body + 4) || 16000;
      bits = buf.readUInt16LE(body + 14) || 16;
      fmtFound = true;
    } else if (id === 'data') {
      data = buf.subarray(body, Math.min(body + size, buf.length));
    }
    pos = body + size + (size % 2); // chunk 按偶数对齐
  }
  if (!fmtFound || !data) throw new Error('WAV 缺少 fmt/data 块');
  if (bits !== 16) throw new Error(`只支持 16-bit PCM（收到 ${bits}-bit）`);
  // 若 data chunk 起始偏移为奇数，Int16Array 构造会抛 RangeError：对齐复制一份安全视图
  const aligned = data.byteOffset % 2 === 0 ? data : Buffer.from(data);
  const pcm = new Int16Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.length / 2));
  return { pcm, sampleRate, channels, durationSec: pcm.length / channels / sampleRate };
}

/** 取单声道（多声道就混成平均） */
export function toMono(p: ParsedWav): Int16Array {
  if (p.channels <= 1) return p.pcm;
  const n = Math.floor(p.pcm.length / p.channels);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let c = 0; c < p.channels; c++) sum += p.pcm[i * p.channels + c];
    out[i] = Math.max(-32768, Math.min(32767, Math.round(sum / p.channels)));
  }
  return out;
}

/** Int16 PCM → [-1,1] 的 Float32 并重采样到目标采样率（线性插值） */
export function resampleToFloat(pcm: Int16Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) {
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
    return out;
  }
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(pcm.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = i * ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(pcm.length - 1, i0 + 1);
    const frac = src - i0;
    const a = pcm[i0] / 32768;
    const b = pcm[i1] / 32768;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Int16 PCM → WAV 字节（本地文件识曲、自检造样本用） */
export function encodeWav16(pcm: Int16Array, sampleRate: number): Buffer {
  const dataLen = pcm.length * 2;
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + dataLen, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // mono
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(dataLen, 40);
  return Buffer.concat([head, Buffer.from(pcm.buffer, pcm.byteOffset, dataLen)]);
}
