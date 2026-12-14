/**
 * 原生「选择文件夹」对话框。
 *
 * 数据服务跑在用户本机上，所以可以借 Windows 自带的 FolderBrowserDialog 拉起系统选择器，
 * 直接拿回**绝对路径**。浏览器侧的 `showDirectoryPicker()` / `<input webkitdirectory>` 拿不到路径，
 * 那样导入结果就没法落库（刷新一次歌单就空），所以「点按钮选文件夹」这件事只能由本机服务做。
 *
 * 约定：
 *   · 只在 Windows 上可用；其它平台或拿不到 PowerShell 时抛 501，前端提示改用粘贴路径。
 *   · 同一时刻只允许一个选择器（再点返回 409），避免窗口叠一堆。
 *   · 用户点「取消」→ 返回空路径，不算错误。
 *   · `ECHOSODA_PICKER_STUB=<路径>` 时直接返回该路径、不弹窗（自检与无头环境用）。
 *
 * 中文路径：不让 PowerShell 往 stdout 写（5.1 的控制台编码会把中文写坏），
 * 而是写到一个 UTF-8 临时文件里，Node 侧按 utf8 读。
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PS = `param([string]$OutFile)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms | Out-Null
# 一个 1×1 的透明置顶宿主窗口：否则对话框会跑到浏览器后面，用户以为没反应
$owner = New-Object System.Windows.Forms.Form
$owner.Text = 'EchoSoda'
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.StartPosition = 'CenterScreen'
$owner.FormBorderStyle = 'None'
$owner.Width = 1
$owner.Height = 1
$owner.Opacity = 0
$owner.Show()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择放音乐的文件夹（会连同子文件夹一起扫描）'
$dlg.ShowNewFolderButton = $false
$res = $dlg.ShowDialog($owner)
$owner.Close()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
  [System.IO.File]::WriteAllText($OutFile, $dlg.SelectedPath, (New-Object System.Text.UTF8Encoding($false)))
}
`;

let busy = false;

export interface PickResult {
  path: string;
  /** true = 用户取消 */
  cancelled: boolean;
}

/** 拉起系统文件夹选择器，返回用户选的绝对路径（取消时 path 为空串） */
export async function pickFolder(timeoutMs = 180_000): Promise<PickResult> {
  const stub = process.env.ECHOSODA_PICKER_STUB;
  if (stub !== undefined) return { path: stub, cancelled: !stub };

  if (process.platform !== 'win32') {
    const err = new Error('当前系统不支持原生文件夹选择器，请直接粘贴文件夹路径');
    (err as Error & { status?: number }).status = 501;
    throw err;
  }
  if (busy) {
    const err = new Error('已经有一个文件夹选择框打开了，先在那边选完或取消');
    (err as Error & { status?: number }).status = 409;
    throw err;
  }

  busy = true;
  const dir = mkdtempSync(join(tmpdir(), 'echosoda-pick-'));
  const script = join(dir, 'pick.ps1');
  const out = join(dir, 'picked.txt');
  writeFileSync(script, PS, 'utf8');
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-OutFile', out],
        { timeout: timeoutMs, windowsHide: true },
        (err, _stdout, stderr) => {
          if (err) {
            // 超时 = 用户把对话框晾着没管，当作取消，别把 3 分钟卡在请求上
            if ((err as Error & { killed?: boolean }).killed) return resolve();
            const msg = (stderr || err.message || '').trim().slice(0, 200);
            return reject(new Error(`拉起文件夹选择器失败：${msg}`));
          }
          resolve();
        }
      );
    });
    let picked = '';
    try {
      picked = readFileSync(out, 'utf8').trim();
    } catch {
      picked = '';
    }
    return { path: picked, cancelled: !picked };
  } finally {
    busy = false;
    rmSync(dir, { recursive: true, force: true });
  }
}
