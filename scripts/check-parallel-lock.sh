#!/usr/bin/env bash
# R356-04 / A7: 并行分支验收锁（独立锁文件零冲突、合流他路测试 0 假阳性、篡改 100% 拦截）。
# 严格兼容 macOS bash 3.2（不使用 associative array 等 bash 4+ 语法）。
#
# 用法:
#   设锁: bash scripts/check-parallel-lock.sh --set <taskName> [--lock-dir <dir>]
#   核查: bash scripts/check-parallel-lock.sh <taskName> [--base <baseBranch>] [--lock-dir <dir>]
set -euo pipefail

MODE="check"
TASK_NAME=""
BASE_REF=""
LOCK_DIR=""

die() {
  echo "[check-parallel-lock] ERROR: $*" >&2
  exit 1
}

usage() {
  echo "Usage:" >&2
  echo "  $0 --set <taskName> [--lock-dir <dir>]" >&2
  echo "  $0 <taskName> [--base <baseBranch>] [--lock-dir <dir>]" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --set)
      MODE="set"
      shift
      if [ $# -gt 0 ] && [ "${1#-}" = "$1" ]; then
        TASK_NAME="$1"
        shift
      fi
      ;;
    --base)
      [ $# -ge 2 ] || usage
      BASE_REF="$2"
      shift 2
      ;;
    --base=*)
      BASE_REF="${1#--base=}"
      shift
      ;;
    --lock-dir)
      [ $# -ge 2 ] || usage
      LOCK_DIR="$2"
      shift 2
      ;;
    --lock-dir=*)
      LOCK_DIR="${1#--lock-dir=}"
      shift
      ;;
    -h|--help)
      usage
      ;;
    -*)
      die "未知参数: $1"
      ;;
    *)
      if [ -z "$TASK_NAME" ]; then
        TASK_NAME="$1"
      else
        die "多余的位置参数: $1"
      fi
      shift
      ;;
  esac
done

[ -n "$TASK_NAME" ] || usage

# 校验任务名合法性，避免路径穿越
case "$TASK_NAME" in
  */*|*..*|*" "*)
    die "非法任务名: $TASK_NAME"
    ;;
esac

REPO_TOP="$(git rev-parse --show-toplevel 2>/dev/null)" || die "当前目录不在 Git 仓库内"

if [ -z "$LOCK_DIR" ]; then
  COMMON_DIR="$(git rev-parse --git-common-dir 2>/dev/null)" || die "无法定位 git common dir"
  case "$COMMON_DIR" in
    /*) ;;
    *) COMMON_DIR="$(cd "$COMMON_DIR" && pwd)" ;;
  esac
  MAIN_ROOT="$(dirname "$COMMON_DIR")"
  LOCK_DIR="${MAIN_ROOT}/.devflow/locks"
fi

LOCK_FILE="${LOCK_DIR}/${TASK_NAME}.lock"
TAG_NAME="devflow/${TASK_NAME}/lock"

# 返回指定 commit 下某文件的 blob hash；不存在时返回 "<DELETED>"
blob_of() {
  local commit="$1"
  local file_path="$2"
  local out
  out="$(git ls-tree "$commit" -- "$file_path" 2>/dev/null | awk '{print $3}')"
  if [ -z "$out" ]; then
    echo "<DELETED>"
  else
    echo "$out"
  fi
}

check_acceptance_clean() {
  local dirty
  dirty="$(git status --porcelain -- tests/acceptance 2>/dev/null || true)"
  if [ -n "$dirty" ]; then
    echo "$dirty" >&2
    die "工作区 tests/acceptance/ 存在未提交改动或未跟踪文件"
  fi
}

# ----------------------------------------------------------------------------
# 设锁模式 (--set)
# ----------------------------------------------------------------------------
if [ "$MODE" = "set" ]; then
  COMMITTED_TESTS="$(git ls-tree -r --name-only HEAD -- tests/acceptance 2>/dev/null || true)"
  [ -n "$COMMITTED_TESTS" ] || die "HEAD 中 tests/acceptance/ 下不存在已提交测试文件，拒绝设锁"

  check_acceptance_clean

  LOCK_COMMIT="$(git rev-parse HEAD)"
  ISO_TIME="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"

  git tag -f -a "$TAG_NAME" -m "parallel acceptance lock: ${TASK_NAME} @ ${LOCK_COMMIT} (${ISO_TIME})" "$LOCK_COMMIT" >/dev/null

  mkdir -p "$LOCK_DIR"
  TMP_LOCK="${LOCK_FILE}.tmp.$$"
  printf '%s %s %s\n' "$TASK_NAME" "$LOCK_COMMIT" "$ISO_TIME" > "$TMP_LOCK"
  mv -f "$TMP_LOCK" "$LOCK_FILE"

  echo "[check-parallel-lock] LOCKED ${TASK_NAME} @ ${LOCK_COMMIT} (tag=${TAG_NAME}, file=${LOCK_FILE})"
  exit 0
fi

# ----------------------------------------------------------------------------
# 核查模式 (check)
# ----------------------------------------------------------------------------
FILE_COMMIT=""
if [ -f "$LOCK_FILE" ]; then
  FILE_COMMIT="$(awk 'NR==1 {print $2}' "$LOCK_FILE")"
  if ! printf '%s\n' "$FILE_COMMIT" | grep -Eq '^[0-9a-f]{40}$'; then
    die "锁文件格式非法: $LOCK_FILE"
  fi
  git cat-file -e "${FILE_COMMIT}^{commit}" 2>/dev/null || die "锁文件指向的提交不存在: $FILE_COMMIT"
fi

TAG_COMMIT="$(git rev-parse --verify "refs/tags/${TAG_NAME}^{commit}" 2>/dev/null || true)"

LOCK_COMMIT=""
if [ -n "$FILE_COMMIT" ] && [ -n "$TAG_COMMIT" ]; then
  if [ "$FILE_COMMIT" != "$TAG_COMMIT" ]; then
    die "锁文件(${FILE_COMMIT})与标签 ${TAG_NAME}(${TAG_COMMIT})指向不一致"
  fi
  LOCK_COMMIT="$FILE_COMMIT"
elif [ -n "$FILE_COMMIT" ]; then
  LOCK_COMMIT="$FILE_COMMIT"
elif [ -n "$TAG_COMMIT" ]; then
  LOCK_COMMIT="$TAG_COMMIT"
else
  die "未找到任务 ${TASK_NAME} 的锁文件(${LOCK_FILE})或标签(${TAG_NAME})"
fi

HEAD_COMMIT="$(git rev-parse HEAD)"

# 1) 锁定提交必须是 HEAD 祖先
if ! git merge-base --is-ancestor "$LOCK_COMMIT" "$HEAD_COMMIT"; then
  die "锁定提交 ${LOCK_COMMIT} 不是当前 HEAD(${HEAD_COMMIT}) 的祖先（分支历史已被改写）"
fi

# 2) 工作区 tests/acceptance/ 必须零未提交改动与零未跟踪文件
check_acceptance_clean

# 3) 解析 --base（可选，指定时须有效）
BASE_COMMIT=""
if [ -n "$BASE_REF" ]; then
  BASE_COMMIT="$(git rev-parse --verify "${BASE_REF}^{commit}" 2>/dev/null)" || die "--base 指定的引用不存在: $BASE_REF"
fi

# 4) 检查 LOCK_COMMIT 是否在 HEAD 的 first-parent 路径上
ON_FIRST_PARENT=0
if [ "$LOCK_COMMIT" = "$HEAD_COMMIT" ]; then
  ON_FIRST_PARENT=1
elif git rev-list --first-parent "$HEAD_COMMIT" | grep -Fxq "$LOCK_COMMIT"; then
  ON_FIRST_PARENT=1
fi

if [ "$ON_FIRST_PARENT" -eq 1 ]; then
  # 沿 first-parent 路径逐提交核查 LOCK_COMMIT..HEAD
  COMMITS="$(git rev-list --first-parent --reverse "${LOCK_COMMIT}..${HEAD_COMMIT}")"
  if [ -n "$COMMITS" ]; then
    while IFS= read -r C; do
      [ -n "$C" ] || continue
      PARENTS_LINE="$(git rev-list --parents -n 1 "$C")"
      # 拆出父提交清单（第 1 字段是 C 自身，第 2 字段是第一父 P1，第 3+ 字段是合入父）
      set -- $PARENTS_LINE
      shift # 丢弃 C 自身
      P1="${1:-}"
      shift || true

      if [ $# -eq 0 ]; then
        # 普通提交：绝对禁止触碰 tests/acceptance/ 任何文件
        TOUCHED="$(git diff-tree --no-commit-id --name-only -r "$P1" "$C" -- tests/acceptance)"
        if [ -n "$TOUCHED" ]; then
          echo "$TOUCHED" >&2
          die "普通提交 ${C} 篡改了 tests/acceptance/（锁定后严禁修改任何验收测试）"
        fi
      else
        # 合并提交：
        # (a) 若指定了 --base，校验全部合入父均为 BASE_COMMIT 的祖先，禁止混入私造分支改动
        if [ -n "$BASE_COMMIT" ]; then
          for MP in "$@"; do
            if ! git merge-base --is-ancestor "$MP" "$BASE_COMMIT"; then
              die "合并提交 ${C} 的合入父 ${MP} 不是 --base(${BASE_REF}) 的祖先，拒绝放行"
            fi
          done
        fi

        # (b) 合并提交自身 combined diff 在 tests/acceptance/ 下必须为空（防冲突解决时夹带私货）
        EVIL_COMBINED="$(git diff-tree -c --no-commit-id --name-only -r "$C" -- tests/acceptance)"
        if [ -n "$EVIL_COMBINED" ]; then
          echo "$EVIL_COMBINED" >&2
          die "合并提交 ${C} 在 tests/acceptance/ 中存在独立于所有父提交的篡改"
        fi

        # (c) 相对第一父发生变化的每个 tests/acceptance/ 文件，必须逐字节等于某个合法合入父 MP，
        #     且该合入父 MP 相对共同祖先 MB 确实改动了该文件（防止借 merge 删掉/回退本分支锁定测试）。
        CHANGED_FILES="$(git diff-tree --no-commit-id --name-only -r "$P1" "$C" -- tests/acceptance)"
        if [ -n "$CHANGED_FILES" ]; then
          while IFS= read -r F; do
            [ -n "$F" ] || continue
            B_C="$(blob_of "$C" "$F")"
            MATCHED_VALID_PARENT=0
            for MP in "$@"; do
              B_MP="$(blob_of "$MP" "$F")"
              if [ "$B_C" = "$B_MP" ]; then
                MB="$(git merge-base "$P1" "$MP" 2>/dev/null || true)"
                if [ -n "$MB" ]; then
                  B_MB="$(blob_of "$MB" "$F")"
                  if [ "$B_MP" != "$B_MB" ]; then
                    MATCHED_VALID_PARENT=1
                    break
                  fi
                else
                  # 无共同祖先的独立合入历史，只要 B_C != <DELETED> 即合法引入
                  if [ "$B_C" != "<DELETED>" ]; then
                    MATCHED_VALID_PARENT=1
                    break
                  fi
                fi
              fi
            done
            if [ "$MATCHED_VALID_PARENT" -ne 1 ]; then
              die "合并提交 ${C} 中文件 ${F} 并非来自合入父的合法上游更新（疑似借 merge 篡改或删除测试）"
            fi
          done <<EOF_FILES
$CHANGED_FILES
EOF_FILES
        fi
      fi
    done <<EOF_COMMITS
$COMMITS
EOF_COMMITS
  fi
else
  # 非 first-parent 链兜底路径（例如将当前分支合入主分支后的复查）
  if [ -n "$BASE_COMMIT" ]; then
    NON_MERGE_TOUCHED="$(git log --no-merges --name-only --format= "${LOCK_COMMIT}..${HEAD_COMMIT}" --not "$BASE_COMMIT" -- tests/acceptance | sed '/^$/d' || true)"
  else
    NON_MERGE_TOUCHED="$(git log --no-merges --name-only --format= "${LOCK_COMMIT}..${HEAD_COMMIT}" -- tests/acceptance | sed '/^$/d' || true)"
  fi
  if [ -n "$NON_MERGE_TOUCHED" ]; then
    echo "$NON_MERGE_TOUCHED" >&2
    die "检测到锁定后非合并提交修改了 tests/acceptance/"
  fi
  MERGES="$(git rev-list --merges "${LOCK_COMMIT}..${HEAD_COMMIT}")"
  if [ -n "$MERGES" ]; then
    while IFS= read -r M; do
      [ -n "$M" ] || continue
      EVIL="$(git diff-tree -c --no-commit-id --name-only -r "$M" -- tests/acceptance)"
      if [ -n "$EVIL" ]; then
        echo "$EVIL" >&2
        die "合并提交 ${M} 在 tests/acceptance/ 中存在非法篡改"
      fi
    done <<EOF_MERGES
$MERGES
EOF_MERGES
  fi
fi

# 5) 最终不变量核验：本任务在 LOCK_COMMIT 引入或独有的验收测试文件，在 HEAD 中必须逐字节一致
if [ -n "$BASE_COMMIT" ]; then
  MB_LOCK_BASE="$(git merge-base "$LOCK_COMMIT" "$BASE_COMMIT" 2>/dev/null || true)"
  if [ -n "$MB_LOCK_BASE" ]; then
    OWN_FILES="$(git diff-tree --no-commit-id --name-only -r "$MB_LOCK_BASE" "$LOCK_COMMIT" -- tests/acceptance)"
    if [ -n "$OWN_FILES" ]; then
      while IFS= read -r OF; do
        [ -n "$OF" ] || continue
        B_LOCK="$(blob_of "$LOCK_COMMIT" "$OF")"
        B_HEAD="$(blob_of "$HEAD_COMMIT" "$OF")"
        if [ "$B_LOCK" != "$B_HEAD" ]; then
          die "本任务锁定文件 ${OF} 在 HEAD 中的内容与锁定提交 ${LOCK_COMMIT} 不一致"
        fi
      done <<EOF_OWN
$OWN_FILES
EOF_OWN
    fi
  fi
fi

echo "[check-parallel-lock] OK ${TASK_NAME} (lock=${LOCK_COMMIT}, head=${HEAD_COMMIT})"
exit 0
