#!/usr/bin/env bash
# r64-genui 验收套件:对话里的 cgui-ui 代码块渲染成界面组件。分两部分:
#   bash tests/acceptance/r64-genui/run.sh                # 纯逻辑部分 t01–t10,不需要浏览器
#   bash tests/acceptance/r64-genui/run.sh browser        # 浏览器部分 browser/b01–b10(Playwright)
#   bash tests/acceptance/r64-genui/run.sh browser b04    # browser 之后的参数原样转给 playwright test
# 纯逻辑部分执行 run-all.mjs,末尾「共 N 个测试文件,失败 M 个」;被测模块的位置可用 GENUI_TEST_MODULE 改。
# 两部分都读前端构建产物 client/dist(纯逻辑的 t10 扫其中有没有 CDN 外链,浏览器部分的后端以生产模式运行),
# 没构建过或改了前端,先跑 npm run build:local。
# 浏览器部分:每个 worker 在 6703–6709 里挑一个空端口起一份后端(临时家目录、假 claude),默认 6 个 worker,
# R64_WORKERS=n 可改。失败截图与 trace 落在 browser/.artifacts。两部分有失败时退出码都非 0。
set -u
SUITE_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SUITE_DIR/../../.." || exit 1
NODE="${NODE:-$(command -v node)}"

if [ "${1:-}" = browser ]; then
  shift
  if [ ! -f client/dist/index.html ]; then
    echo "浏览器部分读 client/dist,先构建前端(npm run build:local)再跑" >&2
    exit 1
  fi
  exec npx playwright test -c "$SUITE_DIR/browser/playwright.config.js" "$@"
fi

if [ "$#" -gt 0 ]; then
  echo "纯逻辑部分不收参数(收到:$*);浏览器部分的参数写在 browser 之后,例如 run.sh browser b04" >&2
  exit 2
fi
exec "$NODE" "$SUITE_DIR/run-all.mjs"
