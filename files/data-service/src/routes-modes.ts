/**
 * 听歌模式 HTTP 路由（/api/modes、/api/modes/:key、/api/modes/:key/refresh）。
 * 数据来自 modes.ts：网易云主题歌单 → 曲库入库 → mode_mixes 按天缓存。
 */
import { HttpError, type Route } from './http.ts';
import type { SrvDeps } from './srv-deps.ts';
import { listModeMixes, ensureModeMix, rebuildModeMix, modeDefOf } from './modes.ts';

export function modeRoutes({ db }: SrvDeps): Route[] {
  return [
    {
      /** 列表页：只读当天缓存（不联网），没生成过的 built:false */
      method: 'GET',
      path: '/api/modes',
      handler: () => ({ ok: true, ...listModeMixes(db) }),
    },
    {
      /** 某个模式的当天混排：没有就现场联网生成（网易云主题歌单 → 歌曲搜索 → 前端兜底） */
      method: 'GET',
      path: '/api/modes/:key',
      handler: async (ctx) => {
        const key = String(ctx.params.key || '');
        if (!modeDefOf(key)) throw new HttpError(404, `没有 key=${key} 的听歌模式`);
        const mix = await ensureModeMix(db, key);
        if (!mix) throw new HttpError(502, '模式生成失败：网易云/QQ 都拿不到这个主题的曲目');
        return { ok: true, ...mix };
      },
    },
    {
      /** 强制换一批（不看当天缓存） */
      method: 'POST',
      path: '/api/modes/:key/refresh',
      handler: async (ctx) => {
        const key = String(ctx.params.key || '');
        if (!modeDefOf(key)) throw new HttpError(404, `没有 key=${key} 的听歌模式`);
        const mix = await rebuildModeMix(db, key);
        if (!mix) throw new HttpError(502, '模式生成失败：网易云/QQ 都拿不到这个主题的曲目');
        return { ok: true, ...mix };
      },
    },
  ];
}
