// 跨端共享会话任务清单重建纯算法（零 Node / DOM 依赖）。
// 供后端 server/services/session-artifacts.js 与前端 client/src/utils/todos.js 同源导入，
// 保证气泡内清单、输入框上方清单与产物面板 task:session 逐项一致。
//
// 规则（老→新顺序回放）：
//   - TodoWrite 是覆盖式整份快照，最新一份即全部 → 末尾向前找第一份直接返回。
//   - 否则回放 TaskCreate/TaskUpdate：TaskCreate 建项（id 从 result "Task #N created"
//     解析，失败按 subject 去重用纯数字自增），TaskUpdate 按 taskId 改 status/subject，
//     status=deleted 移除。
// 返回 null 表示这批调用里没有任何任务清单。

export const TASK_TOOL_NAMES = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList']);

export function rebuildTodosFromTaskCalls(toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return null;
  // TodoWrite 覆盖式快照，最新一份即全部 → 末尾向前找第一份即可。
  for (let i = toolCalls.length - 1; i >= 0; i--) {
    const tc = toolCalls[i];
    if (tc?.name === 'TodoWrite' && Array.isArray(tc.input?.todos)) {
      return tc.input.todos;
    }
  }
  const tasks = new Map();
  const autoKeyBySubject = new Map();
  let autoId = 0;
  let sawTask = false;
  for (const tc of toolCalls) {
    if (tc?.name === 'TaskCreate' && tc.input?.subject) {
      sawTask = true;
      const raw = typeof tc.result === 'string' ? tc.result : (tc.result?.content || '');
      const rid = String(raw).match(/Task #(\d+)/)?.[1];
      if (rid) {
        tasks.set(String(rid), { content: tc.input.subject, status: 'pending', activeForm: tc.input.activeForm || '' });
      } else {
        const subj = String(tc.input.subject);
        let key = autoKeyBySubject.get(subj);
        if (key == null) { key = String(++autoId); autoKeyBySubject.set(subj, key); }
        tasks.set(key, { content: subj, status: 'pending', activeForm: tc.input.activeForm || '' });
      }
    } else if (tc?.name === 'TaskUpdate' && tc.input?.taskId != null) {
      sawTask = true;
      const key = String(tc.input.taskId);
      const cur = tasks.get(key);
      if (tc.input.status === 'deleted') { tasks.delete(key); continue; }
      const next = { ...(cur || { content: '', status: 'pending', activeForm: '' }) };
      if (tc.input.status) next.status = tc.input.status;
      if (tc.input.subject) next.content = tc.input.subject;
      if (tc.input.activeForm) next.activeForm = tc.input.activeForm;
      if (next.content) tasks.set(key, next);
    }
  }
  if (sawTask && tasks.size > 0) return [...tasks.values()];
  return null;
}

/**
 * 将重建后的任务清单格式化为只读 Markdown 文档（供 task:session 产物展示与批注引用）。
 */
export function formatTodosMarkdown(todos) {
  if (!Array.isArray(todos) || todos.length === 0) return '';
  const total = todos.length;
  let completed = 0;
  let inProgress = 0;
  const lines = ['# 任务清单', ''];
  for (const item of todos) {
    if (!item || typeof item !== 'object') continue;
    const status = String(item.status || 'pending').toLowerCase();
    const text = String(item.content || item.subject || '').replace(/[\r\n]+/g, ' ').trim();
    if (!text) continue;
    if (status === 'completed') {
      completed += 1;
      lines.push(`- [x] ${text}`);
    } else if (status === 'in_progress') {
      inProgress += 1;
      const suffix = item.activeForm && String(item.activeForm).trim() !== text
        ? ` _（进行中：${String(item.activeForm).replace(/[\r\n]+/g, ' ').trim()}）_`
        : ' _（进行中）_';
      lines.push(`- [ ] ${text}${suffix}`);
    } else {
      lines.push(`- [ ] ${text}`);
    }
  }
  const summary = `> 共 ${total} 项 · 已完成 ${completed} 项${inProgress > 0 ? ` · 进行中 ${inProgress} 项` : ''}`;
  lines.splice(1, 0, summary);
  return `${lines.join('\n')}\n`;
}
