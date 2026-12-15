#!/usr/bin/env bash
# r240-upstream-errors 验收套件:两个本机代理的上游错误契约(状态码 / x-should-retry / 错误体 / 打码)+ 真实命令行车道。
#   bash tests/acceptance/r240-upstream-errors/run.sh
#   bash tests/acceptance/r240-upstream-errors/run.sh --test-name-pattern=B5    # 额外参数原样转给 node --test
# 端口只用 7751-7759;家目录与工作区在系统临时目录的物理路径下(用完留着);假 Key;不连外网。
# 真实命令行车道需要 claude(可用 R240_CLAUDE_BIN 指定)与 /usr/bin/sandbox-exec。
# 报告:套件目录下 .artifacts/junit.xml;屏幕上每条用例一行 + 末尾 tests / pass / fail 计数。
set -u
SUITE="$(cd "$(dirname "$0")" && pwd)"
NODE="${NODE:-$(command -v node)}"
TMPREAL="$("$NODE" -e 'process.stdout.write(require("fs").realpathSync(require("os").tmpdir()))')"
for p in 7751 7752 7753 7754 7755 7759; do
  if lsof -nP -iTCP:"$p" -sTCP:LISTEN -t >/dev/null 2>&1; then echo "端口 $p 已被占用,中止" >&2; exit 97; fi
done
ROOT="$(mktemp -d "$TMPREAL/r240-XXXXXX")"; ROOT="$(cd "$ROOT" && pwd -P)"
mkdir -p "$SUITE/.artifacts"
export R240_ROOT="$ROOT"
echo "[r240] 隔离根目录 $ROOT(家目录 $ROOT/home)"
cd "$SUITE/../../.." || exit 1
exec env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy \
  "$NODE" --test --test-force-exit --test-concurrency=1 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit "--test-reporter-destination=$SUITE/.artifacts/junit.xml" "$@" \
  "$SUITE/openai.test.mjs" "$SUITE/anthropic.test.mjs" "$SUITE/mask.test.mjs" "$SUITE/retry.test.mjs"
