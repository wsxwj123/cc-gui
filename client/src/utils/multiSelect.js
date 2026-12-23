// 通用多选集合纯函数(供 MultiSelect.jsx 与单测共用)。

// 在当前可见列表 visibleIds 上做并集/差集全选切换,不覆盖其他折叠组或过滤外已选项。
export function toggleVisibleSelection(selected, visibleIds) {
  const prev = selected instanceof Set ? selected : new Set(selected || []);
  const vis = Array.isArray(visibleIds) ? visibleIds : [];
  if (vis.length === 0) return [...prev];
  const allChecked = vis.every((id) => prev.has(id));
  if (allChecked) {
    const visSet = new Set(vis);
    return [...prev].filter((id) => !visSet.has(id));
  }
  const next = new Set(prev);
  for (const id of vis) next.add(id);
  return [...next];
}

// 统计当前已选集合中不在当前可见列表 visibleIds 里的隐藏条目数。
export function countHiddenSelected(selected, visibleIds) {
  if (!Array.isArray(visibleIds)) return 0;
  const prev = selected instanceof Set ? selected : new Set(selected || []);
  if (prev.size === 0) return 0;
  const visSet = new Set(visibleIds);
  let hidden = 0;
  for (const id of prev) {
    if (!visSet.has(id)) hidden += 1;
  }
  return hidden;
}
