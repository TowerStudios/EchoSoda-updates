/**
 * 出厂重置前的自动备份（设置页「清空用户数据」）。
 *
 * 重置会删库里的全部用户数据 + 封面/歌词/偏移量目录 + 登录态 + 代理配置，
 * 是不可逆操作。这里在动手之前先留一份可恢复的现场：
 *
 *   data/backups/<YYYY-MM-DD_HHmmss>/
 *     library.db      重置前的整库快照（VACUUM INTO，含 WAL 里未 checkpoint 的内容）
 *     auth.json       登录 Cookie（存在才有；网易云/B站登出后靠它恢复）
 *     manifest.json   时间、源路径、文件清单
 *
 * 只留最近 3 份（BACKUP_KEEP），更早的目录自动删掉——否则每次重置都留一份库，
 * 久了会把磁盘吃满。目录可用 ECHOSODA_BACKUP_DIR 覆盖（自检用临时目录）。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PKG_ROOT, dbPath, type Db } from './db.ts';
import { authFilePath } from './netease-auth.ts';

/** 保留份数 */
export const BACKUP_KEEP = 3;

export function backupRoot(): string {
  return process.env.ECHOSODA_BACKUP_DIR ? resolve(process.env.ECHOSODA_BACKUP_DIR) : resolve(PKG_ROOT, 'data', 'backups');
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 同一秒内连点两次也不撞名字：base → base_2 → base_3 … */
function freshDir(root: string, base: string): string {
  mkdirSync(root, { recursive: true });
  let dir = join(root, base);
  for (let i = 2; existsSync(dir); i++) dir = join(root, `${base}_${i}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 库快照：优先 VACUUM INTO（一致性快照，不需要关库），失败退回文件复制
 * （复制时连 -wal / -shm 一起带走，否则单独一份 .db 可能缺最近的事务）。
 */
function snapshotDb(db: Db, dest: string): string[] {
  const src = dbPath();
  const target = join(dest, 'library.db');
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    if (existsSync(target) && statSync(target).size > 0) return ['library.db'];
  } catch {
    /* 落到文件复制 */
  }
  const files: string[] = [];
  for (const [from, name] of [
    [src, 'library.db'],
    [`${src}-wal`, 'library.db-wal'],
    [`${src}-shm`, 'library.db-shm'],
  ] as const) {
    if (!existsSync(from)) continue;
    try {
      copyFileSync(from, join(dest, name));
      files.push(name);
    } catch {
      /* 单个文件复制失败不影响其它 */
    }
  }
  return files;
}

/** 只留最近 BACKUP_KEEP 份（按目录名倒序，名字里带时间戳，字典序即时间序） */
export function pruneBackups(keep = BACKUP_KEEP): string[] {
  const root = backupRoot();
  const removed: string[] = [];
  let dirs: string[];
  try {
    dirs = readdirSync(root)
      .filter((n) => {
        try {
          return statSync(join(root, n)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort()
      .reverse();
  } catch {
    return removed;
  }
  for (const name of dirs.slice(keep)) {
    try {
      rmSync(join(root, name), { recursive: true, force: true });
      removed.push(name);
    } catch {
      /* 删不掉就留着，下次再清 */
    }
  }
  return removed;
}

export interface ResetBackup {
  dir: string;
  files: string[];
  pruned: string[];
}

/** 重置/手动/恢复前的现场备份：库快照 + 登录 Cookie，然后按 keep 份数瘦身 */
export function backupBeforeReset(db: Db, reason = 'factory-reset', keep = BACKUP_KEEP): ResetBackup {
  const dir = freshDir(backupRoot(), stamp(new Date()));
  const files = snapshotDb(db, dir);

  const auth = authFilePath();
  if (existsSync(auth)) {
    try {
      copyFileSync(auth, join(dir, 'auth.json'));
      files.push('auth.json');
    } catch {
      /* 登录态复制失败：库快照仍然有效 */
    }
  }

  try {
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({ at: new Date().toISOString(), reason, db: dbPath(), auth, files }, null, 2),
      'utf8'
    );
    files.push('manifest.json');
  } catch {
    /* manifest 只是说明文件 */
  }

  return { dir, files, pruned: pruneBackups(keep) };
}

/** 诊断用：现有备份目录（新 → 旧） */
export function listBackups(): Array<{ name: string; at: number; files: string[] }> {
  const root = backupRoot();
  try {
    return readdirSync(root)
      .map((name) => {
        const p = join(root, name);
        const st = statSync(p);
        if (!st.isDirectory()) return null;
        return { name, at: st.mtimeMs, files: readdirSync(p) };
      })
      .filter((x): x is { name: string; at: number; files: string[] } => x !== null)
      .sort((a, b) => b.at - a.at);
  } catch {
    return [];
  }
}
