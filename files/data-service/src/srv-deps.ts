/**
 * 路由域模块的公共依赖包：server.ts 组装一次传进来，路由文件只拿自己要的。
 * 这样路由文件不做 import 副作用（不 openDb、不 listen），selftest 也能用临时库直接驱动。
 */
import type { Db } from './db.ts';

export interface SrvDeps {
  db: Db;
  PORT: number;
  CACHE_DIR: string;
  WEB_DIR: string;
  /** 音频流链路（srv-audio-stream，db 已绑定） */
  proxyAudio: (ctx: import('./http.ts').Ctx, ti: number, refresh?: boolean) => Promise<unknown>;
  proxyStream: (
    ctx: import('./http.ts').Ctx,
    url: string,
    quality: string,
    source?: string,
    captureTi?: number,
    playSignal?: AbortSignal
  ) => Promise<unknown>;
  streamLocalFile: (ctx: import('./http.ts').Ctx, file: string) => unknown;
  /** B 站收藏夹读取（server.ts 里的登录态包装） */
  readFavorites: (mediaId: string, pages: number) => Promise<unknown>;
  /** 环境代理提示（mihomo 设置页展示用） */
  envSystemProxyHint: () => string;
}
