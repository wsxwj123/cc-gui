import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const JSX_SANDBOX_VIRTUAL_ID = 'virtual:cgui-jsx-sandbox-runtime';
const RESOLVED_JSX_SANDBOX_VIRTUAL_ID = `\0${JSX_SANDBOX_VIRTUAL_ID}`;
const JSX_SANDBOX_ENTRY_PATH = fileURLToPath(new URL('./src/sandbox/jsxRuntimeEntry.js', import.meta.url));
const JSX_SANDBOX_CSS_PATH = fileURLToPath(new URL('./src/sandbox/sandboxBase.css', import.meta.url));
const RAW_SCRIPT_BREAKOUT_RE = /(?:<\/script|<!--|-->)/i;
const RAW_STYLE_BREAKOUT_RE = /<\/style/i;

// 离线 React 19 / JSX 沙箱运行时懒构建插件：
// - 仅在动态 import('virtual:cgui-jsx-sandbox-runtime') 命中时构建，首屏主 chunk 增量 0 KB；
// - dev 模式下缓存结果并通过 addWatchFile + handleHotUpdate 监听入口与样式文件变更自动失效；
// - 构建期硬断言压缩后的 SANDBOX_RUNTIME_JS 不含未转义 `</script`、`<!--`、`-->`。
function cguiJsxSandboxRuntimePlugin() {
  let cachedModuleCode = null;

  async function buildVirtualRuntimeModule() {
    const esbuild = (await import('esbuild')).default || (await import('esbuild'));
    const res = await esbuild.build({
      entryPoints: [JSX_SANDBOX_ENTRY_PATH],
      bundle: true,
      format: 'iife',
      globalName: '__cguiRt',
      platform: 'browser',
      target: ['es2020', 'safari15'],
      minify: true,
      treeShaking: true,
      write: false,
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    // 转义 React DOM 内部字符串字面量中的 "<script"（避免 HTML 解析器误入 script-data-double-escaped 状态）
    const runtimeJs = res.outputFiles[0].text.replace(/(["'])<script/gi, '$1\\x3cscript');
    const breakout = RAW_SCRIPT_BREAKOUT_RE.exec(runtimeJs);
    if (breakout) {
      throw new Error(
        `[cguiJsxSandboxRuntimePlugin] SANDBOX_RUNTIME_JS 包含未转义危险序列: ${breakout[0]}`,
      );
    }
    const baseCss = readFileSync(JSX_SANDBOX_CSS_PATH, 'utf-8');
    if (RAW_STYLE_BREAKOUT_RE.test(baseCss)) {
      throw new Error('[cguiJsxSandboxRuntimePlugin] SANDBOX_BASE_CSS 包含非法 </style 序列');
    }
    return (
      `export const SANDBOX_RUNTIME_JS = ${JSON.stringify(runtimeJs)};\n` +
      `export const SANDBOX_BASE_CSS = ${JSON.stringify(baseCss)};\n`
    );
  }

  return {
    name: 'cgui-jsx-sandbox-runtime',
    resolveId(id) {
      if (id === JSX_SANDBOX_VIRTUAL_ID) return RESOLVED_JSX_SANDBOX_VIRTUAL_ID;
      return null;
    },
    async load(id) {
      if (id !== RESOLVED_JSX_SANDBOX_VIRTUAL_ID) return null;
      this.addWatchFile(JSX_SANDBOX_ENTRY_PATH);
      this.addWatchFile(JSX_SANDBOX_CSS_PATH);
      if (!cachedModuleCode) {
        cachedModuleCode = await buildVirtualRuntimeModule();
      }
      return cachedModuleCode;
    },
    handleHotUpdate(ctx) {
      if (ctx.file === JSX_SANDBOX_ENTRY_PATH || ctx.file === JSX_SANDBOX_CSS_PATH) {
        cachedModuleCode = null;
        const mod = ctx.server.moduleGraph.getModuleById(RESOLVED_JSX_SANDBOX_VIRTUAL_ID);
        if (mod) {
          ctx.server.moduleGraph.invalidateModule(mod);
          return [mod];
        }
      }
      return undefined;
    },
  };
}

// Q1: 把根 package.json 版本烤进 bundle。前端由此获得自己的版本身份,
// 启动时与 /api/health 的 server 版本握手——任何一层(WebView 缓存/代理/
// 打包塞进旧 dist)端出旧 bundle 都会被当场发现,不再"显示最新实为旧版"。
const rootPkg = JSON.parse(
  readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf-8'),
);

export default defineConfig({
  plugins: [react(), tailwindcss(), cguiJsxSandboxRuntimePlugin()],
  define: {
    __BUILD_VERSION__: JSON.stringify(rootPkg.version || 'unknown'),
  },
  server: {
    port: 5173,
    // client/src/utils/plan.js 复用仓库根 server/utils/plan.js —— 共享纯规则必须住在
    // Tauri 会打包的 server 资源树里(反过来 server 导 client/src 在安装包里会 ENOENT)。
    // 该 import 跨出 vite root(client/),dev 走 /@fs/,默认 fs.allow 只含 root → 403
    // 断模块图 = 白屏。显式指定 allow 会【替换】Vite 的默认 root 放行(root 不会自动加回,
    // 漏掉 '.' 连 index.html 都 403 = dev 整体不可用,判官实测),所以 root 必须自己列上;
    // 跨根只放行被 import 的那个目录,不放整个仓库根(否则 dev 下 /@fs 可读
    // CLAUDE.local.md / LEARNINGS.md / .devflow 等)。生产 build 不经这道门。
    fs: { allow: ['.', '../server/utils'] },
    proxy: {
      '/api': 'http://localhost:6677',
      '/ws': {
        target: 'ws://localhost:6677',
        ws: true,
      },
    },
  },
});
