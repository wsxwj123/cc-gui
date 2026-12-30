#!/usr/bin/env bash
# R356-04 / A7: 并行分支验收锁（独立锁文件零冲突、合流他路测试 0 假阳性、篡改 100% 拦截）。
# 严格兼容 macOS bash 3.2（不使用 associative array 等 bash 4+ 语法）。
#
# 用法:
#   设锁: bash scripts/check-parallel-lock.sh --set <taskName> [--lock-dir <dir>] [--force]
#   核查: bash scripts/check-parallel-lock.sh <taskName> [--base <baseBranch>] [--lock-dir <dir>]
set -euo pipefail

MODE="check"
TASK_NAME=""
BASE_REF=""
LOCK_DIR=""
FORCE_SET=0

die() {
  echo "[check-parallel-lock] ERROR: $*" >&2
  exit 1
}

usage() {
  echo "Usage:" >&2
  echo "  $0 --set <taskName> [--lock-dir <dir>] [--force]" >&2
  echo "  $0 <taskName> [--base <baseBranch>] [--lock-dir <dir>]" >&2
  exit 2
}

gitq() {
  git -c core.quotePath=false "$@"
}

validate_task_name() {
  local LC_ALL=C
  local name="$1"
  case "$name" in
    ""|*$'\n'*|*$'\r'*|*..*)
      return 1
      ;;
    [A-Za-z0-9]*)
      case "$name" in
        *[!A-Za-z0-9._-]*) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    *)
      return 1
      ;;
  esac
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
    --force)
      FORCE_SET=1
      shift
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

# 任务名白名单：LC_ALL=C 原生 case 整串校验（封堵多行换行/回车注入与 ..）
validate_task_name "$TASK_NAME" || die "非法任务名（须为单行 ^[A-Za-z0-9][A-Za-z0-9._-]*\$ 且不含 ..）: $TASK_NAME"

# 若调用者传入相对 --lock-dir，先基于调用者原始工作目录固化为绝对路径，再切至仓库根（兼容 POSIX 与 Windows 盘符绝对路径）
ORIG_PWD="$(pwd)"
if [ -n "$LOCK_DIR" ]; then
  case "$LOCK_DIR" in
    /*|[A-Za-z]:/*|[A-Za-z]:\\*) ;;
    *) LOCK_DIR="${ORIG_PWD}/${LOCK_DIR}" ;;
  esac
fi

REPO_TOP="$(gitq rev-parse --show-toplevel 2>/dev/null)" || die "当前目录不在 Git 仓库内"
cd "$REPO_TOP" || die "无法切换至仓库根目录: $REPO_TOP"

if [ -z "$LOCK_DIR" ]; then
  COMMON_DIR="$(gitq rev-parse --git-common-dir 2>/dev/null)" || die "无法定位 git common dir"
  case "$COMMON_DIR" in
    /*|[A-Za-z]:/*|[A-Za-z]:\\*) ;;
    *) COMMON_DIR="$(cd "$COMMON_DIR" && pwd)" ;;
  esac
  MAIN_ROOT="$(dirname "$COMMON_DIR")"
  LOCK_DIR="${MAIN_ROOT}/.devflow/locks"
fi

LOCK_FILE="${LOCK_DIR}/${TASK_NAME}.lock"
TAG_NAME="devflow/${TASK_NAME}/lock"

# 返回指定 commit 下某路径的 "mode:type:hash"；不存在时返回 "<DELETED>"
blob_of() {
  local commit="$1"
  local file_path="$2"
  local out
  out="$(gitq --literal-pathspecs ls-tree "$commit" -- "$file_path" 2>/dev/null | awk 'NR==1 {print $1 ":" $2 ":" $3}')"
  if [ -z "$out" ]; then
    echo "<DELETED>"
  else
    echo "$out"
  fi
}

# 禁止 tests 自身或 tests/acceptance/ 下存在 symlink (120000) 或 submodule/gitlink (160000)
check_no_special_modes() {
  local commit="$1"
  local bad_root bad
  bad_root="$(gitq --literal-pathspecs ls-tree "$commit" -- tests tests/acceptance 2>/dev/null | awk '$1 == "120000" || $1 == "160000" {print}' || true)"
  if [ -n "$bad_root" ]; then
    echo "$bad_root" >&2
    die "提交 ${commit} 的 tests 或 tests/acceptance 为禁止的 symlink(120000)/submodule(160000)"
  fi
  bad="$(gitq --literal-pathspecs ls-tree -r "$commit" -- tests/acceptance 2>/dev/null | awk '$1 == "120000" || $1 == "160000" {print}' || true)"
  if [ -n "$bad" ]; then
    echo "$bad" >&2
    die "提交 ${commit} 的 tests/acceptance/ 中存在禁止的 symlink(120000) 或 submodule(160000) 条目"
  fi
}

check_acceptance_clean() {
  local dirty
  dirty="$(gitq status --porcelain -- tests/acceptance 2>/dev/null || true)"
  if [ -n "$dirty" ]; then
    echo "$dirty" >&2
    die "工作区 tests/acceptance/ 存在未提交改动或未跟踪文件"
  fi
}

# ----------------------------------------------------------------------------
# 设锁模式 (--set)
# ----------------------------------------------------------------------------
if [ "$MODE" = "set" ]; then
  COMMITTED_TESTS="$(gitq ls-tree -r --name-only HEAD -- tests/acceptance 2>/dev/null || true)"
  [ -n "$COMMITTED_TESTS" ] || die "HEAD 中 tests/acceptance/ 下不存在已提交测试文件，拒绝设锁"

  check_no_special_modes HEAD
  check_acceptance_clean

  LOCK_COMMIT="$(gitq rev-parse HEAD)"

  # 防止无意覆盖已有锁：若已有锁文件或 tag 指向不同 commit，需显式 --force
  if [ "$FORCE_SET" -ne 1 ]; then
    if [ -f "$LOCK_FILE" ]; then
      EXIST_FILE_COMMIT="$(awk 'NR==1 {print $2}' "$LOCK_FILE" 2>/dev/null || true)"
      if [ -n "$EXIST_FILE_COMMIT" ] && [ "$EXIST_FILE_COMMIT" != "$LOCK_COMMIT" ]; then
        die "锁文件已存在且指向不同提交 (${EXIST_FILE_COMMIT} != ${LOCK_COMMIT})，如需覆盖请显式传入 --force"
      fi
    fi
    EXIST_TAG_COMMIT="$(gitq rev-parse --verify "refs/tags/${TAG_NAME}^{commit}" 2>/dev/null || true)"
    if [ -n "$EXIST_TAG_COMMIT" ] && [ "$EXIST_TAG_COMMIT" != "$LOCK_COMMIT" ]; then
      die "锁标签 ${TAG_NAME} 已存在且指向不同提交 (${EXIST_TAG_COMMIT} != ${LOCK_COMMIT})，如需覆盖请显式传入 --force"
    fi
  fi

  ISO_TIME="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  gitq tag -f -a "$TAG_NAME" -m "parallel acceptance lock: ${TASK_NAME} @ ${LOCK_COMMIT} (${ISO_TIME})" "$LOCK_COMMIT" >/dev/null

  mkdir -p "$LOCK_DIR"
  TMP_LOCK="${LOCK_FILE}.tmp.$$"
  printf '%s %s %s\n' "$TASK_NAME" "$LOCK_COMMIT" "$ISO_TIME" > "$TMP_LOCK"
  mv -f "$TMP_LOCK" "$LOCK_FILE"

  echo "[check-parallel-lock] LOCKED ${TASK_NAME} @ ${LOCK_COMMIT} (tag=${TAG_NAME}, file=${LOCK_FILE})"
  exit 0
fi

# ----------------------------------------------------------------------------
# 核查模式 (check)：要求锁文件与 tag 双源同在且一致
# ----------------------------------------------------------------------------
[ -f "$LOCK_FILE" ] || die "缺少锁文件: ${LOCK_FILE}"
FILE_COMMIT="$(awk 'NR==1 {print $2}' "$LOCK_FILE")"
if ! printf '%s\n' "$FILE_COMMIT" | grep -Eq '^[0-9a-f]{40}$'; then
  die "锁文件格式非法: $LOCK_FILE"
fi
gitq cat-file -e "${FILE_COMMIT}^{commit}" 2>/dev/null || die "锁文件指向的提交不存在: $FILE_COMMIT"

TAG_COMMIT="$(gitq rev-parse --verify "refs/tags/${TAG_NAME}^{commit}" 2>/dev/null || true)"
[ -n "$TAG_COMMIT" ] || die "缺少锁标签: ${TAG_NAME}（双源校验要求锁文件与标签同时存在）"

if [ "$FILE_COMMIT" != "$TAG_COMMIT" ]; then
  die "锁文件(${FILE_COMMIT})与标签 ${TAG_NAME}(${TAG_COMMIT})指向不一致"
fi

LOCK_COMMIT="$FILE_COMMIT"
HEAD_COMMIT="$(gitq rev-parse HEAD)"

# 1) 锁定提交必须是 HEAD 祖先
if ! gitq merge-base --is-ancestor "$LOCK_COMMIT" "$HEAD_COMMIT"; then
  die "锁定提交 ${LOCK_COMMIT} 不是当前 HEAD(${HEAD_COMMIT}) 的祖先（分支历史已被改写）"
fi

# 2) 工作区 tests/acceptance/ 必须零未提交改动与零未跟踪文件，且无 symlink/submodule
check_acceptance_clean
check_no_special_modes "$LOCK_COMMIT"
check_no_special_modes "$HEAD_COMMIT"

# 3) 解析 --base（可选，指定时须有效）
BASE_COMMIT=""
if [ -n "$BASE_REF" ]; then
  BASE_COMMIT="$(gitq rev-parse --verify "${BASE_REF}^{commit}" 2>/dev/null)" || die "--base 指定的引用不存在: $BASE_REF"
fi

# 4) 检查 LOCK_COMMIT 是否在 HEAD 的 first-parent 路径上（无管道提前关闭，绝不触发 SIGPIPE 141）
ON_FIRST_PARENT=0
if [ "$LOCK_COMMIT" = "$HEAD_COMMIT" ]; then
  ON_FIRST_PARENT=1
else
  FP_COMMITS="$(gitq rev-list --first-parent --reverse "${LOCK_COMMIT}..${HEAD_COMMIT}")"
  if [ -n "$FP_COMMITS" ]; then
    FIRST_STEP="$(printf '%s\n' "$FP_COMMITS" | awk 'NR==1 {print}')"
    FIRST_P1="$(gitq rev-list --parents -n 1 "$FIRST_STEP" | awk '{print $2}')"
    if [ "$FIRST_P1" = "$LOCK_COMMIT" ]; then
      ON_FIRST_PARENT=1
    fi
  fi
fi

# 4.5) 强拒绝无效 --base（防止传入 HEAD 或已包含 HEAD/LOCK_COMMIT 的后代造成 Fail-Open 绕过）
if [ -n "$BASE_COMMIT" ]; then
  if [ "$HEAD_COMMIT" != "$LOCK_COMMIT" ] && gitq merge-base --is-ancestor "$HEAD_COMMIT" "$BASE_COMMIT"; then
    die "--base(${BASE_REF}) 包含当前 HEAD(${HEAD_COMMIT})，禁止用包含 HEAD 的基线绕过锁校验"
  fi
  if [ "$ON_FIRST_PARENT" -eq 0 ] && gitq merge-base --is-ancestor "$LOCK_COMMIT" "$BASE_COMMIT"; then
    die "--base(${BASE_REF}) 已包含锁定提交 ${LOCK_COMMIT}；合入后复查须传合入前基线（如 HEAD^1）"
  fi
fi

if [ "$ON_FIRST_PARENT" -eq 1 ]; then
  # 沿 first-parent 路径逐提交核查 LOCK_COMMIT..HEAD
  COMMITS="$(gitq rev-list --first-parent --reverse "${LOCK_COMMIT}..${HEAD_COMMIT}")"
  if [ -n "$COMMITS" ]; then
    while IFS= read -r C; do
      [ -n "$C" ] || continue
      PARENTS_LINE="$(gitq rev-list --parents -n 1 "$C")"
      set -- $PARENTS_LINE
      shift # 丢弃 C 自身
      P1="${1:-}"
      shift || true

      if [ $# -eq 0 ]; then
        # 普通提交：绝对禁止触碰 tests/acceptance/ 任何文件
        TOUCHED="$(gitq diff-tree --no-commit-id --name-only -r "$P1" "$C" -- tests/acceptance)"
        if [ -n "$TOUCHED" ]; then
          echo "$TOUCHED" >&2
          die "普通提交 ${C} 篡改了 tests/acceptance/（锁定后严禁修改任何验收测试）"
        fi
      else
        # 合并提交：
        CHANGED_FILES="$(gitq diff-tree --no-commit-id --name-only -r "$P1" "$C" -- tests/acceptance)"

        # 未传 --base 时，禁止任何 merge 提交变更 tests/acceptance/（防私造野分支 merge 绕过）
        if [ -z "$BASE_COMMIT" ]; then
          if [ -n "$CHANGED_FILES" ]; then
            echo "$CHANGED_FILES" >&2
            die "未指定 --base，禁止通过合并提交 ${C} 变更 tests/acceptance/"
          fi
          EVIL_COMBINED="$(gitq diff-tree -c --no-commit-id --name-only -r "$C" -- tests/acceptance)"
          if [ -n "$EVIL_COMBINED" ]; then
            echo "$EVIL_COMBINED" >&2
            die "合并提交 ${C} 在 tests/acceptance/ 中存在独立篡改"
          fi
          continue
        fi

        # 指定了 --base：校验全部合入父均为 BASE_COMMIT 的祖先
        for MP in "$@"; do
          if ! gitq merge-base --is-ancestor "$MP" "$BASE_COMMIT"; then
            die "合并提交 ${C} 的合入父 ${MP} 不是 --base(${BASE_REF}) 的祖先，拒绝放行"
          fi
        done

        # 合并提交自身 combined diff 在 tests/acceptance/ 下必须为空
        EVIL_COMBINED="$(gitq diff-tree -c --no-commit-id --name-only -r "$C" -- tests/acceptance)"
        if [ -n "$EVIL_COMBINED" ]; then
          echo "$EVIL_COMBINED" >&2
          die "合并提交 ${C} 在 tests/acceptance/ 中存在独立于所有父提交的篡改"
        fi

        # 相对第一父发生变化的每个 tests/acceptance/ 文件，必须 mode:type:hash 严格等于某个合法合入父 MP，
        # 且该合入父 MP 相对共同祖先 MB 确实改动了该文件（防止借 merge 删掉/回退本分支锁定测试）。
        if [ -n "$CHANGED_FILES" ]; then
          while IFS= read -r F; do
            [ -n "$F" ] || continue
            B_C="$(blob_of "$C" "$F")"
            MATCHED_VALID_PARENT=0
            for MP in "$@"; do
              B_MP="$(blob_of "$MP" "$F")"
              if [ "$B_C" = "$B_MP" ]; then
                MB="$(gitq merge-base "$P1" "$MP" 2>/dev/null || true)"
                if [ -n "$MB" ]; then
                  B_MB="$(blob_of "$MB" "$F")"
                  if [ "$B_MP" != "$B_MB" ]; then
                    MATCHED_VALID_PARENT=1
                    break
                  fi
                else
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
  # 非 first-parent 路径（如分支已合入主分支后的复查）
  if [ -z "$BASE_COMMIT" ]; then
    # 未传 --base 时严禁通过任意路径变更 tests/acceptance/
    DIFF_TO_LOCK="$(gitq diff-tree --no-commit-id --name-only -r "$LOCK_COMMIT" "$HEAD_COMMIT" -- tests/acceptance)"
    if [ -n "$DIFF_TO_LOCK" ]; then
      echo "$DIFF_TO_LOCK" >&2
      die "非 first-parent 路径且未指定 --base，禁止变更 tests/acceptance/"
    fi
  else
    NON_MERGE_TOUCHED="$(gitq log --no-merges --name-only --format= "${LOCK_COMMIT}..${HEAD_COMMIT}" --not "$BASE_COMMIT" -- tests/acceptance | sed '/^$/d' || true)"
    if [ -n "$NON_MERGE_TOUCHED" ]; then
      echo "$NON_MERGE_TOUCHED" >&2
      die "检测到锁定后非合并提交修改了 tests/acceptance/"
    fi
    MERGES="$(gitq rev-list --merges "${LOCK_COMMIT}..${HEAD_COMMIT}" --not "$BASE_COMMIT")"
    if [ -n "$MERGES" ]; then
      while IFS= read -r M; do
        [ -n "$M" ] || continue
        EVIL="$(gitq diff-tree -c --no-commit-id --name-only -r "$M" -- tests/acceptance)"
        if [ -n "$EVIL" ]; then
          echo "$EVIL" >&2
          die "合并提交 ${M} 在 tests/acceptance/ 中存在非法篡改"
        fi
      done <<EOF_MERGES
$MERGES
EOF_MERGES
    fi

    # 最终树全量不变量：OWN_FILES 须与 LOCK_COMMIT 逐字节一致，其余 tests/acceptance/ 文件须与 BASE_COMMIT 逐字节一致
    MB_LOCK_BASE="$(gitq merge-base "$LOCK_COMMIT" "$BASE_COMMIT" 2>/dev/null || true)"
    OWN_LIST=""
    if [ -n "$MB_LOCK_BASE" ]; then
      OWN_LIST="$(gitq diff-tree --no-commit-id --name-only -r "$MB_LOCK_BASE" "$LOCK_COMMIT" -- tests/acceptance)"
    fi
    ALL_UNION="$(
      {
        gitq ls-tree -r --name-only "$HEAD_COMMIT" -- tests/acceptance
        gitq ls-tree -r --name-only "$BASE_COMMIT" -- tests/acceptance
        gitq ls-tree -r --name-only "$LOCK_COMMIT" -- tests/acceptance
      } | sort -u
    )"
    if [ -n "$ALL_UNION" ]; then
      while IFS= read -r UF; do
        [ -n "$UF" ] || continue
        B_HEAD="$(blob_of "$HEAD_COMMIT" "$UF")"
        IS_OWN=0
        if [ -n "$OWN_LIST" ] && printf '%s\n' "$OWN_LIST" | awk -v t="$UF" '$0 == t { found = 1 } END { exit(found ? 0 : 1) }'; then
          IS_OWN=1
        fi
        if [ "$IS_OWN" -eq 1 ]; then
          B_LOCK="$(blob_of "$LOCK_COMMIT" "$UF")"
          if [ "$B_HEAD" != "$B_LOCK" ]; then
            die "非 first-parent 最终树校验失败：本任务锁定文件 ${UF} 与锁定提交不一致"
          fi
        else
          B_BASE="$(blob_of "$BASE_COMMIT" "$UF")"
          if [ "$B_HEAD" != "$B_BASE" ]; then
            die "非 first-parent 最终树校验失败：非本任务文件 ${UF} 与 --base(${BASE_REF}) 不一致"
          fi
        fi
      done <<EOF_UNION
$ALL_UNION
EOF_UNION
    fi
  fi
fi

# 5) 最终不变量核验：本任务在 LOCK_COMMIT 引入或独有的验收测试文件，在 HEAD 中必须 mode:type:hash 逐字节一致
if [ -n "$BASE_COMMIT" ]; then
  MB_LOCK_BASE="$(gitq merge-base "$LOCK_COMMIT" "$BASE_COMMIT" 2>/dev/null || true)"
  if [ -n "$MB_LOCK_BASE" ]; then
    OWN_FILES="$(gitq diff-tree --no-commit-id --name-only -r "$MB_LOCK_BASE" "$LOCK_COMMIT" -- tests/acceptance)"
    if [ -n "$OWN_FILES" ]; then
      while IFS= read -r OF; do
        [ -n "$OF" ] || continue
        B_LOCK="$(blob_of "$LOCK_COMMIT" "$OF")"
        B_HEAD="$(blob_of "$HEAD_COMMIT" "$OF")"
        if [ "$B_LOCK" != "$B_HEAD" ]; then
          die "本任务锁定文件 ${OF} 在 HEAD 中的内容/模式与锁定提交 ${LOCK_COMMIT} 不一致"
        fi
      done <<EOF_OWN
$OWN_FILES
EOF_OWN
    fi
  fi
fi

echo "[check-parallel-lock] OK ${TASK_NAME} (lock=${LOCK_COMMIT}, head=${HEAD_COMMIT})"
exit 0
