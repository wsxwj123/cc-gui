#!/usr/bin/env bash
# r26 验收脚本集:18 个独立脚本,各自用 `node <文件>` 跑,退出码 0 为通过
# (草稿待发队列、更新通道、皮肤导入、权限应答、拖动排序、生图上游等 r26 那一轮修过的问题)。
#   bash tests/acceptance/r26/run.sh                # 全部
#   bash tests/acceptance/r26/run.sh b1 b2 b3 b5    # 只跑文件名以这些前缀开头的
# 每个脚本自己把家目录指到临时目录;用到端口的只用 6703 / 6704。单个脚本限时 300 秒。
# lib.mjs 是共用夹具(tests/unit 下也有单测引用它),不是用例。
# 输出:每个脚本一行 PASS / FAIL(失败时附最后 8 行输出),末尾「计数: 共 N 个 · 失败 M」。
# 有失败、或一个都没跑到时退出码非 0。
set -u
SUITE_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SUITE_DIR/../../.." || exit 1
NODE="${NODE:-$(command -v node)}"

n=0; bad=0
for f in "$SUITE_DIR"/*.mjs; do
  name="$(basename "$f")"
  [ "$name" = lib.mjs ] && continue
  if [ "$#" -gt 0 ]; then
    hit=0
    for prefix in "$@"; do case "$name" in "$prefix"*) hit=1 ;; esac; done
    [ "$hit" = 1 ] || continue
  fi
  n=$((n+1))
  out="$(perl -e 'alarm 300; exec @ARGV' "$NODE" "$f" 2>&1)"; rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "PASS $name"
  else
    bad=$((bad+1)); echo "FAIL rc=$rc $name"
    printf '%s\n' "$out" | tail -8 | sed 's/^/    /'
  fi
done
echo "计数: 共 $n 个 · 失败 $bad"
[ "$n" -gt 0 ] && [ "$bad" -eq 0 ]
