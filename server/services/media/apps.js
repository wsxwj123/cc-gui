// 跨平台系统媒体桥接 — 7 大主流音乐平台静态白名单、Bundle ID / 进程名映射与窗口标题清洗。
// 所有外部枚举校验、窗口标题拆分规则与第三方应用名清洗统一收敛于此，禁止在其他模块散落硬编码分支。

export const VALID_ACTIONS = Object.freeze(['toggle', 'play', 'pause', 'next', 'prev']);

export const VALID_OPEN_APPS = Object.freeze([
  'auto', 'netease', 'qqmusic', 'kugou', 'kuwo', 'spotify', 'apple-music', 'soda',
]);

export const KNOWN_APP_IDS = Object.freeze([
  'netease', 'qqmusic', 'kugou', 'kuwo', 'spotify', 'apple-music', 'soda',
]);

export const SUPPORTED_APPS = Object.freeze({
  netease: Object.freeze({
    id: 'netease',
    name: '网易云音乐',
    macosBundleIds: Object.freeze(['com.netease.163music']),
    macosOpenName: 'NeteaseMusic',
    macosAppPaths: Object.freeze(['/Applications/NeteaseMusic.app']),
    winProcesses: Object.freeze(['cloudmusic', 'NeteaseCloudMusic']),
    winAumidHints: Object.freeze(['cloudmusic', 'netease', '163music']),
    winScheme: 'orpheus',
    winUri: 'orpheus://',
    winExePaths: Object.freeze([
      '$env:ProgramFiles\\NetEase\\CloudMusic\\cloudmusic.exe',
      '${env:ProgramFiles(x86)}\\NetEase\\CloudMusic\\cloudmusic.exe',
      '$env:LocalAppData\\NetEase\\CloudMusic\\cloudmusic.exe',
    ]),
    linuxNames: Object.freeze(['netease-cloud-music', 'cloudmusic', 'netease']),
    linuxBins: Object.freeze(['netease-cloud-music']),
    titleOrder: 'title-artist',
    titleSuffixes: Object.freeze(['网易云音乐', 'NeteaseMusic', 'NetEase Cloud Music']),
  }),
  qqmusic: Object.freeze({
    id: 'qqmusic',
    name: 'QQ 音乐',
    macosBundleIds: Object.freeze(['com.tencent.QQMusicMac']),
    macosOpenName: 'QQMusic',
    macosAppPaths: Object.freeze(['/Applications/QQMusic.app']),
    winProcesses: Object.freeze(['QQMusic']),
    winAumidHints: Object.freeze(['qqmusic']),
    winScheme: 'qqmusic',
    winUri: 'qqmusic://',
    winExePaths: Object.freeze([
      '$env:ProgramFiles\\Tencent\\QQMusic\\QQMusic.exe',
      '${env:ProgramFiles(x86)}\\Tencent\\QQMusic\\QQMusic.exe',
      '$env:LocalAppData\\Tencent\\QQMusic\\QQMusic.exe',
    ]),
    linuxNames: Object.freeze(['qqmusic']),
    linuxBins: Object.freeze(['qqmusic']),
    titleOrder: 'title-artist',
    titleSuffixes: Object.freeze(['QQ音乐', 'QQ 音乐', 'QQMusic']),
  }),
  kugou: Object.freeze({
    id: 'kugou',
    name: '酷狗音乐',
    macosBundleIds: Object.freeze(['com.kugou.mac']),
    macosOpenName: 'KugouMusic',
    macosAppPaths: Object.freeze(['/Applications/KugouMusic.app']),
    winProcesses: Object.freeze(['KuGou']),
    winAumidHints: Object.freeze(['kugou']),
    winScheme: 'kugou',
    winUri: 'kugou://',
    winExePaths: Object.freeze([
      '$env:ProgramFiles\\KuGou\\KGMusic\\KuGou.exe',
      '${env:ProgramFiles(x86)}\\KuGou\\KGMusic\\KuGou.exe',
      '$env:LocalAppData\\KuGou\\KGMusic\\KuGou.exe',
    ]),
    linuxNames: Object.freeze(['kugou']),
    linuxBins: Object.freeze(['kugou']),
    titleOrder: 'title-artist',
    titleSuffixes: Object.freeze(['酷狗音乐', 'KugouMusic', 'KuGou']),
  }),
  kuwo: Object.freeze({
    id: 'kuwo',
    name: '酷我音乐',
    macosBundleIds: Object.freeze(['cn.kuwo.KuwoMusic']),
    macosOpenName: 'KuwoMusic',
    macosAppPaths: Object.freeze(['/Applications/KuwoMusic.app']),
    winProcesses: Object.freeze(['KwMusic']),
    winAumidHints: Object.freeze(['kwmusic', 'kuwo']),
    winScheme: 'kwmusic',
    winUri: 'kwmusic://',
    winExePaths: Object.freeze([
      '$env:ProgramFiles\\kuwo\\kuwomusic\\KwMusic.exe',
      '${env:ProgramFiles(x86)}\\kuwo\\kuwomusic\\KwMusic.exe',
      '$env:LocalAppData\\kuwo\\kuwomusic\\KwMusic.exe',
    ]),
    linuxNames: Object.freeze(['kuwo']),
    linuxBins: Object.freeze(['kuwo']),
    titleOrder: 'title-artist',
    titleSuffixes: Object.freeze(['酷我音乐', 'KuwoMusic', 'KwMusic']),
  }),
  spotify: Object.freeze({
    id: 'spotify',
    name: 'Spotify',
    macosBundleIds: Object.freeze(['com.spotify.client']),
    macosOpenName: 'Spotify',
    macosAppPaths: Object.freeze(['/Applications/Spotify.app']),
    winProcesses: Object.freeze(['Spotify']),
    winAumidHints: Object.freeze(['spotify']),
    winScheme: 'spotify',
    winUri: 'spotify:',
    winExePaths: Object.freeze([
      '$env:AppData\\Spotify\\Spotify.exe',
      '$env:LocalAppData\\Microsoft\\WindowsApps\\Spotify.exe',
    ]),
    linuxNames: Object.freeze(['spotify']),
    linuxBins: Object.freeze(['spotify']),
    titleOrder: 'artist-title',
    titleSuffixes: Object.freeze(['Spotify', 'Spotify Free', 'Spotify Premium']),
  }),
  'apple-music': Object.freeze({
    id: 'apple-music',
    name: 'Apple Music',
    macosBundleIds: Object.freeze(['com.apple.Music']),
    macosOpenName: 'Music',
    macosAppPaths: Object.freeze(['/System/Applications/Music.app', '/Applications/Music.app']),
    winProcesses: Object.freeze(['AppleMusic', 'iTunes']),
    winAumidHints: Object.freeze(['applemusic', 'appleinc.applemusicwin', 'itunes']),
    winScheme: 'music',
    winUri: 'music:',
    winExePaths: Object.freeze([
      '$env:ProgramFiles\\iTunes\\iTunes.exe',
      '${env:ProgramFiles(x86)}\\iTunes\\iTunes.exe',
    ]),
    linuxNames: Object.freeze(['apple-music']),
    linuxBins: Object.freeze(['apple-music']),
    titleOrder: 'title-artist',
    titleSuffixes: Object.freeze(['Apple Music', 'Music', '音乐', 'iTunes']),
  }),
  soda: Object.freeze({
    id: 'soda',
    name: '汽水音乐',
    macosBundleIds: Object.freeze(['com.soda.music']),
    macosOpenName: '汽水音乐',
    macosAppPaths: Object.freeze(['/Applications/汽水音乐.app']),
    winProcesses: Object.freeze(['SodaMusic']),
    winAumidHints: Object.freeze(['sodamusic', 'soda.music']),
    winScheme: 'sodamusic',
    winUri: 'sodamusic://',
    winExePaths: Object.freeze([
      '$env:LocalAppData\\SodaMusic\\SodaMusic.exe',
      '$env:ProgramFiles\\SodaMusic\\SodaMusic.exe',
      '${env:ProgramFiles(x86)}\\SodaMusic\\SodaMusic.exe',
    ]),
    linuxNames: Object.freeze(['soda-music', 'sodamusic']),
    linuxBins: Object.freeze(['soda-music']),
    titleOrder: 'title-artist',
    titleSuffixes: Object.freeze(['汽水音乐', 'SodaMusic']),
  }),
});

export const APP_LIST = Object.freeze(KNOWN_APP_IDS.map((id) => SUPPORTED_APPS[id]));

/**
 * macOS 菜单栏标签归一化：将全角斜杠 ／ 统一为 /，折叠连续空白并转为小写。
 */
export function normalizeMacMenuLabel(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\uFF0F/g, '/').replace(/\s+/g, ' ').trim().toLowerCase();
}

// macOS 第三方播放器声明式标准控制菜单词表（精确全等匹配，杜绝「循环播放 / 随机播放」误中）
export const MACOS_CONTROL_MENU_SPEC = Object.freeze({
  menuNames: Object.freeze(['控制', '播放控制', '播放', 'controls', 'control', 'playback', 'play']),
  items: Object.freeze({
    pause: Object.freeze(['暂停', '暂停播放', 'pause']),
    play: Object.freeze(['播放', '继续播放', 'play', 'resume']),
    toggle: Object.freeze(['播放/暂停', '播放 / 暂停', '暂停/播放', '暂停 / 播放', 'play/pause', 'play / pause']),
    next: Object.freeze(['下一个', '下一首', '下一曲', 'next', 'next track', 'skip forward']),
    prev: Object.freeze(['上一个', '上一首', '上一曲', 'previous', 'previous track', 'skip back']),
  }),
});

// 精确 Bundle ID 反查表（macOS 杜绝宽泛正则误中 com.netease.uuremote 等无关应用）
const MACOS_BUNDLE_MAP = new Map();
for (const app of APP_LIST) {
  for (const bid of app.macosBundleIds) {
    MACOS_BUNDLE_MAP.set(bid, app);
  }
}

export function matchAppByBundleId(bundleId) {
  if (typeof bundleId !== 'string' || !bundleId) return null;
  return MACOS_BUNDLE_MAP.get(bundleId) || null;
}

export function matchAppByWinSource(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const low = raw.trim().toLowerCase();
  const base = low.replace(/\.exe$/i, '');
  for (const app of APP_LIST) {
    for (const p of app.winProcesses) {
      if (base === p.toLowerCase()) return app;
    }
  }
  for (const app of APP_LIST) {
    for (const hint of app.winAumidHints) {
      if (low.includes(hint)) return app;
    }
  }
  return null;
}

export function matchAppByLinuxPlayer(playerName) {
  if (typeof playerName !== 'string' || !playerName.trim()) return null;
  const low = playerName.trim().toLowerCase();
  // playerctl -a 实例名可能带 `.instance1234` 后缀
  const base = low.split('.')[0];
  for (const app of APP_LIST) {
    for (const name of app.linuxNames) {
      if (low === name || base === name) return app;
    }
  }
  return null;
}

/**
 * 清洗单行曲目文本字段（title / artist / album）：替换换行符为空格并截断至 maxLen。
 */
export function normalizeMediaText(raw, maxLen = 300) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n]+/g, ' ').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, maxLen);
}

/**
 * 未知第三方播放器 appId === 'other' 时的 appName 清洗规则：
 * 剔除 ASCII 控制字符、剥离尾部 .exe / .app 及 AUMID 的 !App / 包哈希后缀，折叠空白并裁剪至 <= 60 字符。
 */
export function sanitizeAppName(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!s) return '';
  // 剥离路径前缀（若为完整可执行路径）
  const slashIdx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  if (slashIdx >= 0 && slashIdx < s.length - 1) {
    s = s.slice(slashIdx + 1);
  }
  // 剥离 Windows UWP AUMID 尾部 `!App` / `!AppId` 以及包发布者哈希 `_8wekyb3d8bbwe`
  s = s.replace(/![A-Za-z0-9._-]+$/, '');
  s = s.replace(/_[a-z0-9]{10,16}$/i, '');
  // 剥离尾部 .exe / .app（大小写不敏感）
  s = s.replace(/\.(?:exe|app)$/i, '');
  // 折叠空白并裁剪至 <= 60 字符
  s = s.replace(/\s+/g, ' ').trim().slice(0, 60);
  return s;
}

/**
 * 窗口标题清洗：过滤纯应用名、剥离尾部应用后缀、按 ' - ' 拆分并依平台 titleOrder 返回 { title, artist }。
 */
export function parseWindowTitle(rawTitle, appId) {
  const cleaned = normalizeMediaText(rawTitle, 300);
  if (!cleaned) return { title: '', artist: '' };
  const app = typeof appId === 'string' && Object.hasOwn(SUPPORTED_APPS, appId) ? SUPPORTED_APPS[appId] : null;
  const suffixes = app ? app.titleSuffixes : [];
  const lowCleaned = cleaned.toLowerCase();

  // 纯应用名（未播放或仅主界面）视为无曲目信息
  for (const s of suffixes) {
    if (lowCleaned === s.toLowerCase()) return { title: '', artist: '' };
  }

  // 剥离尾部应用后缀（如 "晴天 - 周杰伦 - 网易云音乐"）
  let body = cleaned;
  for (const s of suffixes) {
    const tail = ` - ${s}`;
    if (body.toLowerCase().endsWith(tail.toLowerCase())) {
      body = body.slice(0, body.length - tail.length).trim();
      break;
    }
  }
  if (!body) return { title: '', artist: '' };

  const sep = ' - ';
  const idx = body.indexOf(sep);
  if (idx === -1) {
    return { title: body.slice(0, 300), artist: '' };
  }
  const first = body.slice(0, idx).trim();
  const rest = body.slice(idx + sep.length).trim();
  if (!first || !rest) {
    return { title: (first || rest).slice(0, 300), artist: '' };
  }

  if (app?.titleOrder === 'artist-title') {
    return { title: rest.slice(0, 300), artist: first.slice(0, 300) };
  }
  return { title: first.slice(0, 300), artist: rest.slice(0, 300) };
}
