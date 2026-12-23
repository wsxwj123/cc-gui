// 跨平台系统媒体桥接 — Windows 实现（PS 5.1 UTF-8 + 反射 AsTask WinRT SMTC + 进程标题只读回退）。
// 安全红线：
//   1. 所有 PowerShell 脚本均为硬编码静态字符串预编码为 UTF-16LE Base64，零外部参数拼接；
//   2. 严禁 Add-Type -TypeDefinition 触发 csc.exe 编译；仅加载系统预编译 System.Runtime.WindowsRuntime；
//   3. 无活跃 SMTC 会话时绝不发送全局媒体键；进程标题回退恒定 canControl: false。
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  APP_LIST, SUPPORTED_APPS, VALID_ACTIONS, VALID_OPEN_APPS,
  matchAppByWinSource, parseWindowTitle, sanitizeAppName,
} from './apps.js';

const execFileAsync = promisify(nodeExecFile);
const PS_TIMEOUT_MS = 1500;
const PS_MAX_BUFFER = 128 * 1024;

const UTF8_HEADER = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'`;

const WINRT_HELPER = `Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function Await-WinRT($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.GetAwaiter().GetResult()
}
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null`;

// 白名单进程名静态字面量数组（用于无 SMTC 会话时的只读回退）
const WIN_PROCESS_LITERALS = APP_LIST.flatMap((a) => a.winProcesses).map((p) => `'${p}'`).join(', ');

const STATUS_SCRIPT = `${UTF8_HEADER}
$result = $null
try {
  ${WINRT_HELPER}
  $mgr = Await-WinRT ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  $session = $null
  if ($mgr) {
    $sessions = $mgr.GetSessions()
    if ($sessions) {
      foreach ($s in $sessions) {
        $info = $s.GetPlaybackInfo()
        if ($info -and [int]$info.PlaybackStatus -eq 4) { $session = $s; break }
      }
    }
    if (-not $session) { $session = $mgr.GetCurrentSession() }
  }
  if ($session) {
    $props = Await-WinRT ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
    $info = $session.GetPlaybackInfo()
    $tl = $session.GetTimelineProperties()
    $status = if ($info) { [int]$info.PlaybackStatus } else { 0 }
    $posMs = if ($tl) { [int64][Math]::Round($tl.Position.TotalMilliseconds) } else { 0 }
    $durMs = if ($tl) { [int64][Math]::Round($tl.EndTime.TotalMilliseconds) } else { 0 }
    $lastUpdMs = 0
    if ($tl -and $tl.LastUpdatedTime.Year -gt 1970) {
      $lastUpdMs = [int64]$tl.LastUpdatedTime.ToUnixTimeMilliseconds()
    }
    $result = @{
      source = 'smtc'
      aumid = [string]$session.SourceAppUserModelId
      playbackStatus = $status
      title = if ($props) { [string]$props.Title } else { '' }
      artist = if ($props) { [string]$props.Artist } else { '' }
      album = if ($props) { [string]$props.AlbumTitle } else { '' }
      positionMs = $posMs
      durationMs = $durMs
      lastUpdatedMs = $lastUpdMs
      nowMs = [int64][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
  }
} catch {}
if (-not $result) {
  $names = @(${WIN_PROCESS_LITERALS})
  $procs = Get-Process -Name $names -ErrorAction SilentlyContinue
  $picked = $null
  foreach ($p in $procs) {
    if ($p.MainWindowTitle -and $p.MainWindowTitle.Trim().Length -gt 0) { $picked = $p; break }
  }
  if (-not $picked -and $procs) { $picked = @($procs)[0] }
  if ($picked) {
    $result = @{
      source = 'process'
      processName = [string]$picked.ProcessName
      windowTitle = [string]$picked.MainWindowTitle
    }
  } else {
    $result = @{ source = 'none' }
  }
}
$result | ConvertTo-Json -Compress`;

const CONTROL_METHOD_MAP = Object.freeze({
  toggle: 'TryTogglePlayPauseAsync',
  play: 'TryPlayAsync',
  pause: 'TryPauseAsync',
  next: 'TrySkipNextAsync',
  prev: 'TrySkipPreviousAsync',
});

function buildControlScript(methodName) {
  return `${UTF8_HEADER}
${WINRT_HELPER}
$mgr = Await-WinRT ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$session = $null
if ($mgr) {
  $sessions = $mgr.GetSessions()
  if ($sessions) {
    foreach ($s in $sessions) {
      $info = $s.GetPlaybackInfo()
      if ($info -and [int]$info.PlaybackStatus -eq 4) { $session = $s; break }
    }
  }
  if (-not $session) { $session = $mgr.GetCurrentSession() }
}
if (-not $session) {
  Write-Output 'UNAVAILABLE'
  exit 0
}
$ok = Await-WinRT ($session.${methodName}()) ([bool])
if ($ok) { Write-Output 'OK' } else { Write-Output 'UNAVAILABLE' }`;
}

function buildOpenOneSnippet(app) {
  const exeLines = app.winExePaths
    .map((p) => `  if (Test-Path "${p}") { Start-Process -FilePath "${p}"; Write-Output 'OPENED:${app.id}'; exit 0 }`)
    .join('\n');
  return `  $regPath = 'Registry::HKEY_CLASSES_ROOT\\${app.winScheme}'
  if ((Test-Path $regPath) -and ($null -ne (Get-ItemProperty -Path $regPath -Name 'URL Protocol' -ErrorAction SilentlyContinue))) {
    Start-Process '${app.winUri}'
    Write-Output 'OPENED:${app.id}'
    exit 0
  }
${exeLines}`;
}

function buildOpenSingleScript(app) {
  return `${UTF8_HEADER}
${buildOpenOneSnippet(app)}
Write-Output 'NOT_FOUND'`;
}

function buildOpenAutoScript() {
  const runningChecks = APP_LIST.map((app) => {
    const names = app.winProcesses.map((p) => `'${p}'`).join(', ');
    return `if (Get-Process -Name @(${names}) -ErrorAction SilentlyContinue) {
${buildOpenOneSnippet(app)}
}`;
  }).join('\n');
  const installChecks = APP_LIST.map((app) => buildOpenOneSnippet(app)).join('\n');
  return `${UTF8_HEADER}
${runningChecks}
${installChecks}
Write-Output 'NOT_FOUND'`;
}

const encodePs = (script) => Buffer.from(script, 'utf16le').toString('base64');

export const WIN32_SCRIPTS_B64 = Object.freeze({
  status: encodePs(STATUS_SCRIPT),
  control: Object.freeze(
    Object.fromEntries(VALID_ACTIONS.map((a) => [a, encodePs(buildControlScript(CONTROL_METHOD_MAP[a]))])),
  ),
  open: Object.freeze(
    Object.fromEntries(
      VALID_OPEN_APPS.map((appId) => [
        appId,
        encodePs(appId === 'auto' ? buildOpenAutoScript() : buildOpenSingleScript(SUPPORTED_APPS[appId])),
      ]),
    ),
  ),
});

// 暴露静态源码（只读）供白盒单测校验 UTF-8 首行、零 Add-Type -TypeDefinition 与 OPENED:<appId> 标记
export const WIN32_SCRIPTS_RAW = Object.freeze({
  status: STATUS_SCRIPT,
  openAuto: buildOpenAutoScript(),
});

function runEncodedPs(execFile, encoded) {
  return execFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER, windowsHide: true },
  );
}

export function createWin32Adapter(deps = {}) {
  const execFile = deps.execFile || execFileAsync;

  return {
    async getStatus() {
      const { stdout } = await runEncodedPs(execFile, WIN32_SCRIPTS_B64.status);
      const text = String(stdout || '').trim();
      if (!text) return { available: false, canControl: false };
      let data;
      try { data = JSON.parse(text); } catch { return { available: false, canControl: false }; }

      if (data?.source === 'smtc') {
        const matched = matchAppByWinSource(data.aumid);
        const appId = matched ? matched.id : 'other';
        const appName = matched ? matched.name : (sanitizeAppName(data.aumid) || 'Media');
        const playing = Number(data.playbackStatus) === 4;
        const durationMs = Math.max(0, Math.round(Number(data.durationMs) || 0));
        const hasTimeline = durationMs > 0;
        let positionMs = 0;
        if (hasTimeline) {
          positionMs = Math.max(0, Math.round(Number(data.positionMs) || 0));
          const lastUpdatedMs = Number(data.lastUpdatedMs) || 0;
          const nowMs = Number(data.nowMs) || Date.now();
          if (playing && lastUpdatedMs > 0) {
            const delta = nowMs - lastUpdatedMs;
            if (delta >= 0 && delta <= 3600_000) {
              positionMs += delta;
            }
          }
          positionMs = Math.max(0, Math.min(durationMs, Math.round(positionMs)));
        }
        return {
          available: true,
          playing,
          title: typeof data.title === 'string' ? data.title : '',
          artist: typeof data.artist === 'string' ? data.artist : '',
          album: typeof data.album === 'string' ? data.album : '',
          positionMs,
          durationMs: hasTimeline ? durationMs : 0,
          hasTimeline,
          appId,
          appName,
          canControl: true,
        };
      }

      if (data?.source === 'process') {
        const matched = matchAppByWinSource(data.processName);
        if (!matched) return { available: false, canControl: false };
        const parsed = parseWindowTitle(data.windowTitle, matched.id);
        return {
          available: true,
          playing: false,
          title: parsed.title,
          artist: parsed.artist,
          album: '',
          positionMs: 0,
          durationMs: 0,
          hasTimeline: false,
          appId: matched.id,
          appName: matched.name,
          canControl: false,
        };
      }

      return { available: false, canControl: false };
    },

    async control(action) {
      const encoded = typeof action === 'string' && Object.hasOwn(WIN32_SCRIPTS_B64.control, action)
        ? WIN32_SCRIPTS_B64.control[action]
        : null;
      if (!encoded) return { executed: false, reason: 'UNAVAILABLE' };
      const { stdout } = await runEncodedPs(execFile, encoded);
      const out = String(stdout || '').trim();
      if (out === 'OK') return { executed: true };
      return { executed: false, reason: 'UNAVAILABLE' };
    },

    async openApp(app) {
      const encoded = typeof app === 'string' && Object.hasOwn(WIN32_SCRIPTS_B64.open, app)
        ? WIN32_SCRIPTS_B64.open[app]
        : null;
      if (!encoded) return { opened: false, reason: 'APP_NOT_FOUND' };
      const { stdout } = await runEncodedPs(execFile, encoded);
      const out = String(stdout || '').trim();
      const m = /^OPENED:([a-z0-9-]+)$/m.exec(out);
      if (m) {
        return { opened: true, app: m[1] };
      }
      if (out === 'NOT_FOUND' || /^NOT_FOUND$/m.test(out)) {
        return { opened: false, reason: 'APP_NOT_FOUND' };
      }
      throw new Error(`Windows openApp unexpected output: ${out.slice(0, 80)}`);
    },
  };
}
