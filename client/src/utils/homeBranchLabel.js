// r367 P1-HOME-BRANCH-LABEL-01:
// 首页输入框底部运行模式胶囊（data-testid="home-worktree-toggle"）文案、悬停提示与无障碍标签纯函数。
// 非独立分支直改态直接展示当前工作区真实 Git 分支名，取代静态「本地直改」。

/**
 * 解析首页运行模式胶囊的展示文案与无障碍元数据。
 *
 * @param {object} [params]
 * @param {boolean} [params.isCurrentWorktree=false] 当前目录本身是否已是独立分支工作树
 * @param {boolean} [params.effectiveIsolate=false] 是否已启用独立分支隔离运行
 * @param {boolean} [params.isHomeRestricted=false] 是否处于公网受限模式
 * @param {object|null} [params.homeGitSummary=null] `/api/worktree/session-summary` 返回的 Git 摘要
 * @param {boolean} [params.homeGitProbing=false] 是否正在探测当前目录 Git 分支
 * @returns {{ label: string, title: string, ariaLabel: string, branchName: string, localOptionTitle: string }}
 */
export function resolveHomeBranchLabel({
  isCurrentWorktree = false,
  effectiveIsolate = false,
  isHomeRestricted = false,
  homeGitSummary = null,
  homeGitProbing = false,
} = {}) {
  const isValidGitRepo = homeGitSummary?.isGitRepo === true;
  const isTrusted = homeGitSummary?.trusted !== false;
  const rawBranch = typeof homeGitSummary?.branch === 'string' ? homeGitSummary.branch.trim() : '';
  // 探测中 / 非 Git 仓库 / 未信任目录均不得沿用陈旧或未校验的 branchName
  const branchName = !homeGitProbing && isValidGitRepo && isTrusted ? rawBranch : '';
  // 分离 HEAD 严格限定为：探测完成 + 确认为已信任 Git 仓库 + 无符号分支名
  const isDetachedHead = !homeGitProbing && isValidGitRepo && isTrusted && !branchName;

  const localOptionTitle = branchName || (isDetachedHead ? 'HEAD' : '当前分支');

  if (isCurrentWorktree) {
    return {
      label: '已在独立分支',
      title: '当前目录已在独立分支工作树中，无需重复隔离',
      ariaLabel: '已在独立分支',
      branchName,
      localOptionTitle,
    };
  }

  if (effectiveIsolate) {
    return {
      label: '独立分支',
      title: '在独立分支工作树中隔离运行',
      ariaLabel: '独立分支',
      branchName,
      localOptionTitle,
    };
  }

  if (homeGitProbing) {
    return {
      label: '当前分支',
      title: isHomeRestricted
        ? '公网受限模式暂不支持切换独立分支（探测分支中…）'
        : '在当前目录直接修改（探测分支中…）',
      ariaLabel: '当前分支（探测中）',
      branchName: '',
      localOptionTitle: '当前分支',
    };
  }

  if (!isValidGitRepo) {
    return {
      label: '当前分支',
      title: isHomeRestricted
        ? '公网受限模式暂不支持切换独立分支'
        : '在当前目录直接修改',
      ariaLabel: '当前分支',
      branchName: '',
      localOptionTitle: '当前分支',
    };
  }

  if (!isTrusted) {
    return {
      label: '当前分支',
      title: isHomeRestricted
        ? '公网受限模式暂不支持切换独立分支'
        : '当前目录尚未信任，暂无法读取分支名（在当前目录直接修改）',
      ariaLabel: '当前分支（目录未信任）',
      branchName: '',
      localOptionTitle: '当前分支',
    };
  }

  if (branchName) {
    return {
      label: branchName,
      title: isHomeRestricted
        ? `公网受限模式暂不支持切换独立分支（当前分支：${branchName}）`
        : `当前分支（${branchName}）：在当前目录直接修改`,
      ariaLabel: `当前分支 ${branchName}`,
      branchName,
      localOptionTitle: branchName,
    };
  }

  return {
    label: 'HEAD',
    title: isHomeRestricted
      ? '公网受限模式暂不支持切换独立分支（当前分支：HEAD）'
      : '当前处于分离 HEAD 状态：在当前目录直接修改',
    ariaLabel: '当前分支 HEAD（分离头指针）',
    branchName: '',
    localOptionTitle: 'HEAD',
  };
}
