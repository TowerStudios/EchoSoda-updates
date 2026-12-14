/**
 * 外部依赖体检（首用缺口 6）：yt-dlp / mihomo 二进制是否就位。
 * GET /api/deps —— 纯本地检查，不联网。前端设置页据此给「怎么装」的指引。
 */
import { ytDlpBinary } from './ytmusic.ts';
import { findBinary } from './mihomo.ts';

export interface DepsReport {
  ytdlp: { ok: boolean; path: string; hint: string };
  mihomo: { ok: boolean; path: string; hint: string };
}

export function depsReport(): DepsReport {
  const yt = ytDlpBinary();
  const mh = findBinary();
  return {
    ytdlp: {
      ok: Boolean(yt),
      path: yt,
      hint: yt
        ? ''
        : '未找到 yt-dlp：YouTube Music 档会自动跳过。安装：winget install yt-dlp，或从 https://github.com/yt-dlp/yt-dlp/releases 下载 exe 放进 PATH（或设 ECHOSODA_YTDLP）',
    },
    mihomo: {
      ok: Boolean(mh),
      path: mh,
      hint: mh
        ? ''
        : '未找到 mihomo 内核：代理（VPN）整块不可用，YouTube Music 档自动跳过。下载 Mihomo Meta 放到 tools/mihomo/mihomo.exe（或设 ECHOSODA_MIHOMO_BIN）',
    },
  };
}
