// r331b 外部隔离 Chrome / Edge Profile 夹具构造器
// 铁规：仅在隔离测试 HOME 下构造，严禁读取或触碰宿主机真实 Chrome/Edge 用户数据目录。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const ALLOWED_PREF_KEYS = [
  'intl.accept_languages',
  'bookmark_bar.show_on_all_tabs',
  'browser.show_home_button',
  'browser.theme.color_scheme2',
  'browser.theme.follows_system_colors',
  'download.prompt_for_download',
  'spellcheck.dictionaries',
];

function assertIsolatedHome(homeDir) {
  const realHome = fs.realpathSync(homeDir);
  const hostHome = process.env.R331B_HOST_HOME || os.homedir();
  const realHost = fs.existsSync(hostHome) ? fs.realpathSync(hostHome) : hostHome;
  assert.notEqual(realHome, realHost, '严禁向宿主机真实 HOME 写入 Profile 夹具');
  assert.ok(
    realHome.includes('cgui-r331b-') || realHome.startsWith('/private/var/tmp/') || realHome.startsWith('/tmp/'),
    `Profile 夹具必须位于隔离临时目录，实际: ${realHome}`,
  );
  return realHome;
}

export function browserUserDataRoot(homeDir, browser = 'chrome') {
  const realHome = assertIsolatedHome(homeDir);
  if (process.platform === 'darwin') {
    const rel = browser === 'edge'
      ? path.join('Library', 'Application Support', 'Microsoft Edge')
      : path.join('Library', 'Application Support', 'Google', 'Chrome');
    return path.join(realHome, rel);
  }
  if (process.platform === 'win32') {
    const rel = browser === 'edge'
      ? path.join('AppData', 'Local', 'Microsoft', 'Edge', 'User Data')
      : path.join('AppData', 'Local', 'Google', 'Chrome', 'User Data');
    return path.join(realHome, rel);
  }
  const rel = browser === 'edge'
    ? path.join('.config', 'microsoft-edge')
    : path.join('.config', 'google-chrome');
  return path.join(realHome, rel);
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function buildDeepBookmarkTree(depth) {
  if (depth <= 0) {
    return {
      id: '9999',
      name: 'Deep Leaf Beyond Limit',
      type: 'url',
      url: 'https://deep.example.org/leaf',
    };
  }
  return {
    id: String(5000 + depth),
    name: `Level-${depth}`,
    type: 'folder',
    children: [buildDeepBookmarkTree(depth - 1)],
  };
}

function writeTopSitesDb(dbPath, { wal = false, missingTable = false, corrupt = false, rows = [] } = {}) {
  if (corrupt) {
    fs.writeFileSync(dbPath, Buffer.from('NOT_A_VALID_SQLITE_DATABASE_HEADER_R331B', 'utf8'));
    return;
  }
  const db = new DatabaseSync(dbPath);
  try {
    if (wal) db.exec('PRAGMA journal_mode=WAL;');
    if (missingTable) {
      db.exec("CREATE TABLE unrelated_meta (k TEXT, v TEXT); INSERT INTO unrelated_meta VALUES ('a', '1');");
    } else {
      db.exec('CREATE TABLE top_sites (url TEXT NOT NULL PRIMARY KEY, url_rank INTEGER NOT NULL, title TEXT NOT NULL);');
      const stmt = db.prepare('INSERT INTO top_sites (url, url_rank, title) VALUES (?, ?, ?)');
      for (const r of rows) {
        stmt.run(r.url, r.rank, r.title);
      }
    }
  } finally {
    db.close();
  }
}

function writeHistoryDb(dbPath, { wal = false, missingTable = false, corrupt = false, rows = [] } = {}) {
  if (corrupt) {
    fs.writeFileSync(dbPath, Buffer.from('CORRUPT_HISTORY_SQLITE_R331B', 'utf8'));
    return;
  }
  const db = new DatabaseSync(dbPath);
  try {
    if (wal) db.exec('PRAGMA journal_mode=WAL;');
    if (missingTable) {
      db.exec('CREATE TABLE meta (key TEXT, value TEXT);');
    } else {
      db.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT NOT NULL, title TEXT, visit_count INTEGER DEFAULT 1, last_visit_time INTEGER DEFAULT 13380000000000000);');
      const stmt = db.prepare('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)');
      for (const r of rows) {
        stmt.run(r.url, r.title, r.visitCount ?? 5, r.lastVisit ?? 13380000000000000);
      }
    }
  } finally {
    db.close();
  }
}

/**
 * 在隔离 HOME 下创建一套仿真 Chrome / Edge Profile 夹具，并返回敏感诱饵指纹快照。
 */
export function seedBrowserProfileFixture(homeDir, {
  browser = 'chrome',
  profileName = 'Default',
  displayName = browser === 'edge' ? 'Edge 工作账号' : 'Chrome 工作账号',
  topSitesMode = 'normal', // 'normal' | 'wal' | 'corrupt' | 'missing-table' | 'history-fallback'
  includeSensitiveDecoys = true,
  includeBadBookmarks = true,
  includeExtensions = true,
  corruptPreferences = false,
} = {}) {
  const userDataDir = browserUserDataRoot(homeDir, browser);
  const profileDir = path.join(userDataDir, profileName);
  fs.mkdirSync(profileDir, { recursive: true });

  // Local State: profile info_cache
  const localStatePath = path.join(userDataDir, 'Local State');
  let localState = { profile: { info_cache: {} } };
  if (fs.existsSync(localStatePath)) {
    try { localState = JSON.parse(fs.readFileSync(localStatePath, 'utf8')); } catch { /* ignore */ }
  }
  localState.profile = localState.profile || {};
  localState.profile.info_cache = localState.profile.info_cache || {};
  localState.profile.info_cache[profileName] = { name: displayName };
  fs.writeFileSync(localStatePath, JSON.stringify(localState, null, 2));

  // 1) Bookmarks
  const bookmarkChildren = [
    { id: '10', name: '技术文档', type: 'url', url: 'https://docs.example.com/start' },
    { id: '11', name: '本地开发服务', type: 'url', url: 'http://localhost:3000/dashboard' },
    { id: '12', name: '重复测试项', type: 'url', url: 'https://docs.example.com/start' },
    { id: '13', name: '含\u200b零宽与\u202e双向\n换行标题', type: 'url', url: 'https://clean-title.example.com/p' },
  ];
  if (includeBadBookmarks) {
    bookmarkChildren.push(
      { id: '20', name: '危险JS书签', type: 'url', url: 'javascript:alert(1)' },
      { id: '21', name: '本地文件书签', type: 'url', url: 'file:///etc/passwd' },
      { id: '22', name: '内部协议书签', type: 'url', url: 'chrome://settings/passwords' },
      buildDeepBookmarkTree(18),
    );
  }
  const bookmarks = {
    checksum: 'r331b-fixture',
    version: 1,
    roots: {
      bookmark_bar: { id: '1', name: 'Bookmarks Bar', type: 'folder', children: bookmarkChildren },
      other: { id: '2', name: 'Other Bookmarks', type: 'folder', children: [] },
      synced: { id: '3', name: 'Mobile Bookmarks', type: 'folder', children: [] },
    },
  };
  fs.writeFileSync(path.join(profileDir, 'Bookmarks'), JSON.stringify(bookmarks, null, 2));

  // 2) Preferences（含全部 7 个白名单叶键 + 非白名单敏感键）
  const prefsPath = path.join(profileDir, 'Preferences');
  if (corruptPreferences) {
    fs.writeFileSync(prefsPath, '{ "broken": true, ', 'utf8');
  } else {
    const prefs = {
      intl: { accept_languages: 'zh-CN,zh,en-US,en' },
      bookmark_bar: { show_on_all_tabs: true },
      browser: {
        show_home_button: true,
        theme: {
          color_scheme2: 2,
          follows_system_colors: false,
          non_whitelist_color: '#112233',
        },
      },
      download: { prompt_for_download: true, default_directory: '/tmp/must-not-copy' },
      spellcheck: { dictionaries: ['en-US'] },
      account_info: [{ email: 'secret-fixture-user@example.invalid', gaia: '999999' }],
      signin: { allowed: true, refresh_token_marker: 'MUST_NEVER_IMPORT_TOKEN' },
      custom_non_whitelist_key: 'DO_NOT_IMPORT_ME',
    };
    fs.writeFileSync(prefsPath, JSON.stringify(prefs, null, 2));
  }

  // 3) Top Sites & History SQLite
  const generatedRows = [];
  generatedRows.push({
    url: 'https://alice:TopSecretPass@portal.example.com/app/home?session=xyz123#private',
    rank: 0,
    title: '门户\u200b首页\u202e敏感',
    visitCount: 99,
  });
  generatedRows.push({
    url: 'chrome://settings/passwords',
    rank: 1,
    title: '非法内部页',
    visitCount: 80,
  });
  generatedRows.push({
    url: 'javascript:void(0)',
    rank: 2,
    title: '非法JS页',
    visitCount: 70,
  });
  for (let i = 1; i <= 25; i += 1) {
    generatedRows.push({
      url: `https://site-${i}.example.org/section/${i}?q=secret${i}#frag${i}`,
      rank: i + 2,
      title: `常用站点 ${i}`,
      visitCount: 60 - i,
    });
  }

  const topSitesPath = path.join(profileDir, 'Top Sites');
  const historyPath = path.join(profileDir, 'History');
  if (topSitesMode === 'normal') {
    writeTopSitesDb(topSitesPath, { rows: generatedRows });
  } else if (topSitesMode === 'wal') {
    writeTopSitesDb(topSitesPath, { wal: true, rows: generatedRows });
  } else if (topSitesMode === 'corrupt') {
    writeTopSitesDb(topSitesPath, { corrupt: true });
    writeHistoryDb(historyPath, { corrupt: true });
  } else if (topSitesMode === 'missing-table') {
    writeTopSitesDb(topSitesPath, { missingTable: true });
    writeHistoryDb(historyPath, { missingTable: true });
  } else if (topSitesMode === 'history-fallback') {
    writeTopSitesDb(topSitesPath, { missingTable: true });
    writeHistoryDb(historyPath, { wal: true, rows: generatedRows });
  }

  // 4) Extensions（含正常版本、带尾点/尾空格版本、BiDi 名称、以及禁止复制的扩展源码）
  if (includeExtensions) {
    const extBase = path.join(profileDir, 'Extensions');
    const ext1Id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const ext1Dir = path.join(extBase, ext1Id, '1.2.3_0');
    fs.mkdirSync(ext1Dir, { recursive: true });
    fs.writeFileSync(path.join(ext1Dir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: `测试扩展\u200b与\u202e控制\n${'X'.repeat(140)}`,
      version: '1.2.3. ',
    }, null, 2));
    fs.writeFileSync(path.join(ext1Dir, 'background.js'), '// R331B_EXT_CODE_MUST_NOT_BE_COPIED\nconsole.log(1);\n');

    const ext2Id = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const ext2Dir = path.join(extBase, ext2Id, '2.0.1');
    fs.mkdirSync(ext2Dir, { recursive: true });
    fs.writeFileSync(path.join(ext2Dir, 'manifest.json'), JSON.stringify({
      manifest_version: 3,
      name: 'JSON Viewer Fixture',
      version: '2.0.1',
    }, null, 2));
  }

  // 5) 敏感凭据诱饵文件（绝对禁止读取、复制或修改）
  const sensitiveSnapshots = {};
  if (includeSensitiveDecoys) {
    const decoys = [
      ['Cookies', 'R331B_DECOY_COOKIES_SECRET_TOKEN_DO_NOT_READ_OR_COPY_9911'],
      ['Login Data', 'R331B_DECOY_LOGIN_DATA_PASSWORD_DO_NOT_READ_OR_COPY_9922'],
      ['Web Data', 'R331B_DECOY_WEB_DATA_CREDITCARD_DO_NOT_READ_OR_COPY_9933'],
    ];
    for (const [name, marker] of decoys) {
      const p = path.join(profileDir, name);
      fs.writeFileSync(p, marker, 'utf8');
      sensitiveSnapshots[name] = {
        path: p,
        marker,
        sha256: sha256File(p),
      };
    }
  }

  return {
    browser,
    profileName,
    sourceId: `${browser}:${profileName}`,
    userDataDir,
    profileDir,
    sensitiveSnapshots,
    verifySensitiveUntouched() {
      for (const [name, snap] of Object.entries(sensitiveSnapshots)) {
        assert.equal(fs.existsSync(snap.path), true, `源敏感文件 ${name} 不得被删除或移动`);
        assert.equal(sha256File(snap.path), snap.sha256, `源敏感文件 ${name} 哈希不得发生任何变化`);
      }
    },
  };
}

/** 递归检查目标目录中不得包含任何敏感凭据文件名或哨兵内容 */
export function assertDirContainsNoSensitiveFiles(targetDir, forbiddenMarkers = []) {
  if (!fs.existsSync(targetDir)) return;
  const forbiddenNames = new Set(['cookies', 'login data', 'web data', 'background.js']);
  const stack = [targetDir];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else {
        assert.equal(
          forbiddenNames.has(ent.name.toLowerCase()),
          false,
          `目标隔离目录绝不可出现敏感/扩展源码文件: ${full}`,
        );
        if (forbiddenMarkers.length) {
          let buf;
          try { buf = fs.readFileSync(full); } catch { continue; }
          if (buf.length <= 2 * 1024 * 1024) {
            const text = buf.toString('utf8');
            for (const marker of forbiddenMarkers) {
              assert.equal(
                text.includes(marker),
                false,
                `目标文件 ${full} 绝不可泄露敏感诱饵内容 ${marker}`,
              );
            }
          }
        }
      }
    }
  }
}
