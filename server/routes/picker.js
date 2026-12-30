import { Router } from 'express';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { platform, homedir } from 'os';
import { isTunnelRestrictedRead } from '../services/local-only-gate.js';
import { powershellExePath } from '../utils/win-cmd.js';

const execFileP = promisify(execFile);
const router = Router();

/**
 * POST /api/pick-directory
 * Opens the OS-native folder picker, blocks until the user chooses or cancels.
 * Returns: { path: "/abs/path" } on pick, { path: null } on cancel.
 *
 * macOS uses AppleScript (`choose folder`). Windows uses PowerShell +
 * System.Windows.Forms.FolderBrowserDialog. The Express server must be
 * running under a GUI session (not headless / SSH) for the dialog to appear.
 */
router.post('/pick-directory', async (req, res) => {
  if (isTunnelRestrictedRead(req)) {
    return res.status(403).json({ ok: false, code: 'LOCAL_ONLY', error: '该功能仅限电脑本机操作，公网受限访问已拦截' });
  }
  // Windows — PowerShell + .NET WinForms FolderBrowserDialog.
  if (platform() === 'win32') {
    const promptText = String(req.body?.prompt || '选择工作区目录').replace(/[\r\n\0]+/g, ' ');
    const startDirRaw = ((req.body?.startDir && typeof req.body.startDir === 'string')
      ? req.body.startDir
      : `${homedir()}\\Desktop`).replace(/[\r\n\0]+/g, '');
    // 通过子进程环境变量传参，脚本内仅读取 $env:CGUI_PICKER_*，彻底杜绝 PowerShell 5.1 Unicode 弯引号单引号逃逸。
    const script = [
      // UTF-8 stdout so Chinese paths survive the round-trip (Windows
      // PowerShell 5's default is the system code page → garbled CJK).
      "[Console]::OutputEncoding = $OutputEncoding = [System.Text.Encoding]::UTF8",
      "Add-Type -AssemblyName System.Windows.Forms",
      // CP-1:FolderBrowserDialog 由独立 powershell 进程开,不属于 GUI 窗口、拿不到前台焦点 →
      // 被 GUI 窗口盖在后面(用户报"被置顶的 GUI 盖住")。给它一个 TopMost 的隐藏 owner 窗口,
      // ShowDialog($owner) 让对话框继承置顶、强制显示在最前。
      "$owner = New-Object System.Windows.Forms.Form",
      "$owner.TopMost = $true",
      "$owner.ShowInTaskbar = $false",
      "$owner.Opacity = 0",
      "[void]$owner.Show(); [void]$owner.Activate()",
      "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$dlg.Description = $env:CGUI_PICKER_PROMPT",
      "$dlg.SelectedPath = $env:CGUI_PICKER_START_DIR",
      "$dlg.ShowNewFolderButton = $true",
      "$r = $dlg.ShowDialog($owner)",
      "$owner.Close()",
      "if ($r -eq 'OK') { Write-Output $dlg.SelectedPath }",
    ].join('; ');
    try {
      // -Sta: WinForms REQUIRES single-threaded apartment; PowerShell defaults
      // to MTA which crashes ShowDialog with "OLE called on a thread that
      // hasn't been initialized as STA".
      const { stdout } = await execFileP(powershellExePath(process.env), [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Sta', '-Command', script,
      ], {
        timeout: 120000,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          CGUI_PICKER_PROMPT: promptText,
          CGUI_PICKER_START_DIR: startDirRaw,
        },
      });
      const dir = stdout.trim();
      if (!dir) return res.json({ path: null });  // user cancelled
      res.json({ path: dir });
    } catch (err) {
      res.status(500).json({ error: String(err.stderr || err.message || '') });
    }
    return;
  }
  if (platform() !== 'darwin') {
    return res.status(501).json({ error: 'native picker only supported on macOS / Windows — paste an absolute path instead' });
  }
  try {
    const promptText = String(req.body?.prompt || '选择工作区目录');
    // Two practical issues with the previous one-line incantation:
    //
    // 1) `choose folder` without `default location` makes the OS remember
    //    wherever the user last picked. After one pick inside
    //    ~/Desktop/claude/, every subsequent project-add dialog reopens
    //    there — gives users the impression that "every new project gets
    //    forced into claude/". Pin the start to ~/Desktop (or a caller-
    //    supplied dir) so the picker always starts in a sane neutral spot.
    //
    // 2) `POSIX path of (choose folder ...)` returns paths with a trailing
    //    slash. A trailing slash propagates into the project's hash
    //    (`path.replace(/[/\s]/g, '-')` yields an extra trailing dash),
    //    which breaks CLI session resume + downstream git operations.
    //    Strip it here.
    const startDirRaw = (req.body?.startDir && typeof req.body.startDir === 'string')
      ? req.body.startDir
      : `${homedir()}/Desktop`;
    // Proper AppleScript string escaping: backslash FIRST (else we'd double-
    // escape the quotes we add next), then double-quote, then drop newlines/
    // control chars so a crafted prompt can't break out of the quoted literal
    // and append `& (do shell script ...)`.
    const escAS = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ');
    const safeStart = escAS(startDirRaw);
    const safePrompt = escAS(promptText);
    // CP-1 的 mac 对称修复:对话框由独立 osascript 进程弹出,它不是前台 app → 框开在
    // GUI 窗口后面(用户报"GUI 挡住导入窗口",实为框沉底,GUI 窗口 layer 实测=0 并非置顶)。
    // 先 `tell me to activate` 把 osascript 自己提为前台,choose folder 即出现在最上层。
    const { stdout } = await execFileP(
      'osascript',
      [
        '-e', 'tell me to activate',
        '-e', `POSIX path of (choose folder with prompt "${safePrompt}" default location POSIX file "${safeStart}")`,
      ],
      { timeout: 120000 },
    );
    let dir = stdout.trim();
    if (!dir) return res.json({ path: null });
    dir = dir.replace(/\/+$/, '') || '/';
    res.json({ path: dir });
  } catch (err) {
    const msg = String(err.stderr || err.message || '');
    if (/(?:User canceled|cancelled|user gave up)/i.test(msg)) {
      return res.json({ path: null });
    }
    res.status(500).json({ error: msg });
  }
});

export default router;
