#!/usr/bin/env node

const { spawn } = require('node:child_process');
const { existsSync, mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');

const root = process.cwd();
// 被测后端放在临时家目录里跑,不碰真实的 ~/.claude、~/.claude-gui:后端启动时会清理电脑操控的授权文件,
// 而授权文件按登录用户的家目录定位(os.userInfo().homedir,不看 HOME),只设 HOME 挡不住,
// 要用预加载把取家目录的两个函数也指到临时目录。--import 传文件 URL,Windows 的盘符路径才认。
const PRELOAD = pathToFileURL(join(root, 'tests', 'unit', 'q8-helpers', 'cu-preload.mjs')).href;
// 不含受保护端口 6677 / 6689 / 6710 / 8788 / 8789 / 8798 / 8799。
const PORTS = [6686, 6687, 6688, 6690, 6691];

function waitForReady(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`server did not become ready\n${output}`)), timeoutMs);
    const onData = (chunk) => {
      output += chunk.toString();
      // 只认 'server READY'，不认品牌名：b366880 把 "Claude GUI"→"cc-gui" 全仓改名时
      // 漏了这里，冒烟测试从此永远超时（服务端其实起来了）。品牌名会再变，横幅语义不会。
      if (output.includes('server READY')) {
        clearTimeout(timer);
        resolve(output);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    // 等 'close'(stdio 全部关闭)再判失败:端口被占时后端立即退出,'exit' 可能先于最后一段 stderr
    // 到达,输出里看不到 EADDRINUSE 就不会换端口。
    child.on('close', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early with code ${code}\n${output}`));
    });
  });
}

async function spawnServer(home) {
  let lastError = null;
  const inherited = { ...process.env };
  for (const k of Object.keys(inherited)) if (k.startsWith('ANTHROPIC_')) delete inherited[k];
  for (const k of ['CLAUDE_CONFIG_DIR', 'CGUI_WATCHDOG', 'CGUI_TAURI']) delete inherited[k];
  for (const port of PORTS) {
    const child = spawn(process.execPath, ['--import', PRELOAD, 'server/index.js'], {
      cwd: root,
      env: {
        ...inherited,
        HOME: home,
        USERPROFILE: home,
        CU_TEST_HOME: home,
        PORT: String(port),
        HOST: '127.0.0.1',
        CGUI_DISABLE_FILE_WATCHER: '1',
        CGUI_ENABLE_LOCAL_ROUTES: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      await waitForReady(child, 8000);
      return { child, port };
    } catch (error) {
      child.kill();
      lastError = error;
      if (!/EADDRINUSE/.test(error.message)) break;
    }
  }
  throw lastError || new Error('server did not start');
}

async function fetchText(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const text = await response.text();
    return { response, text };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const home = mkdtempSync(join(tmpdir(), 'cgui-smoke-'));
  try {
    await smoke(home);
  } finally {
    // 后端刚被结束时可能还在往临时目录写,删除失败只提示、不改变冒烟结论。
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.error(`[http-smoke] 临时家目录没删掉,可手动删除:${home}(${error.message})`);
    }
  }
}

async function smoke(home) {
  const { child, port } = await spawnServer(home);

  try {
    const baseUrl = `http://127.0.0.1:${port}`;

    const health = await fetchText(`${baseUrl}/api/health`, 2500);
    if (health.response.status !== 200 || !/"ok":true/.test(health.text)) {
      throw new Error(`/api/health failed: ${health.response.status} ${health.text.slice(0, 120)}`);
    }

    const html = await fetchText(`${baseUrl}/`, 2500);
    // 这是"跑之前先 build"的冒烟测试：`/` 由 client/dist 提供。没构建过时会拿到 404，
    // 光报 "404" 看不出该做什么。
    if (html.response.status === 404 && !existsSync(join(root, 'client', 'dist', 'index.html'))) {
      throw new Error('client/dist 不存在，先跑 `npm run build`（本测试校验的是构建产物）');
    }
    if (html.response.status !== 200) throw new Error(`/ failed: ${html.response.status}`);
    const scriptMatch = html.text.match(/src="(\/assets\/[^"]+\.js)"/);
    if (!scriptMatch) throw new Error('HTML did not reference a JS asset');

    const js = await fetchText(`${baseUrl}${scriptMatch[1]}`, 2500);
    if (js.response.status !== 200) throw new Error(`${scriptMatch[1]} failed: ${js.response.status}`);

    console.log(`[http-smoke] ok http://127.0.0.1:${port}`);
  } finally {
    child.kill();
  }
}

main().catch((error) => {
  console.error(`[http-smoke] failed: ${error.message}`);
  process.exit(1);
});
