import React from 'react';
import { Terminal, Wrench, Puzzle, Folder, Plug } from './Icon.jsx';
import { slashBlocked, slashNativeNotice, slashMenuScrollTop } from '../utils/slashCommands.js';

// 图标与来源标签都按每条命令的 source(后端命令列表接口给出,取值见接口文件 2.1);
// 常量名沿用 TYPE_*(单测 check-r97-home-slash 按名字锁定)。未知来源按「其他」显示。
const TYPE_ICONS = {
  builtin: Terminal,
  user: Wrench,
  project: Folder,
  plugin: Puzzle,
  mcp: Plug,
  other: Terminal,
};

const TYPE_LABELS = {
  builtin: '内置',
  user: '个人',
  project: '工作区',
  plugin: '插件',
  mcp: 'MCP',
  other: '其他',
};

// r229:菜单渲染全部条目(不再只显示前 50 条),键盘上下选中的条目可能在可见区外,由这个回调 ref 滚回来。
// 只挂在选中项上;只改菜单自己滚动容器(按钮的父元素)的 scrollTop,不用 scrollIntoView(会带着外层和页面一起滚)。
// 容器的类名(默认值与首页传入的)都带 absolute,是按钮的 offsetParent,offsetTop 即相对容器内容顶端的位置。
// 用模块级的同一个函数:只有选中项换了元素(上下键、筛选后换了条目)React 才调用它,别的重渲染不调用,
// 鼠标滚过菜单之后不会被拉回。
function keepSelectedInView(item) {
  const box = item?.parentElement;
  if (!box) return;
  box.scrollTop = slashMenuScrollTop({
    itemTop: item.offsetTop,
    itemHeight: item.offsetHeight,
    scrollTop: box.scrollTop,
    clientHeight: box.clientHeight,
    isFirst: box.querySelector(':scope > button') === item,
  });
}

// className 默认值 = 会话内输入框的弹出方向(向上)。首页 composer 垂直居中,向上会被
// 顶栏切掉列表顶部(默认选中项就在那里),所以首页传向下弹的那串。
export function SlashCommandMenu({
  commands,
  selectedIndex = 0,
  provider = 'Anthropic',
  isAnthropic = true,
  native = null,
  onPick,
  className = 'glass-popover absolute bottom-full left-0 right-0 mb-3 max-h-80 overflow-y-auto z-30 animate-glass-rise',
}) {
  const notice = slashNativeNotice(native);
  return (
    <div className={className}>
      <div className="px-3 py-2 text-[0.75rem] text-ink-muted uppercase tracking-wider font-body border-b border-white/20 flex items-center justify-between">
        <span>Slash 命令</span>
        <span className="text-ink-ghost">
          {commands.length} 个 · {provider}{!isAnthropic && ' (cc switch)'}
        </span>
      </div>
      {notice && (
        <div role="status" className="px-3 py-1.5 text-[0.75rem] leading-snug text-warning bg-warning/10 border-b border-white/20 font-body break-words">
          {notice}
        </div>
      )}
      {commands.map((c, i) => {
        const Icon = TYPE_ICONS[c.source] || Terminal;
        const blocked = slashBlocked(c, isAnthropic);
        const partial = c.requiresAnthropic === 'partial' && !isAnthropic;
        const interactiveOnly = !!c.interactiveOnly;
        const tipParts = [];
        if (c.note) tipParts.push(c.note);
        if (interactiveOnly) tipParts.push('CLI 仅在交互式终端响应此命令；GUI 内会收到 "isn\'t available in this environment"');
        if (blocked) tipParts.push(`当前端点 ${provider} 不支持此命令`);
        else if (partial) tipParts.push(`当前端点 ${provider} 下行为可能不准`);
        const tip = tipParts.join(' · ') || c.desc;
        return (
          <button
            key={c.name}
            ref={i === selectedIndex ? keepSelectedInView : undefined}
            onClick={() => onPick(c)}
            disabled={blocked}
            title={tip}
            className={`w-full text-left px-3 py-2.5 flex items-center gap-2 transition-colors ${
              blocked
                ? 'opacity-40 cursor-not-allowed'
                : i === selectedIndex ? 'bg-accent/12' : 'cg-hover'
            }`}
          >
            <Icon size={12} className="text-accent shrink-0" />
            <span className={`text-xs font-mono shrink-0 ${blocked ? 'line-through text-ink-ghost' : 'text-ink-soft'}`}>
              {c.name}
            </span>
            <span className="text-[0.75rem] text-ink-faint font-body truncate flex-1">{c.desc}</span>
            {interactiveOnly && (
              <span className="text-[0.6875rem] px-1 py-0.5 bg-canvas-deep text-ink-faint rounded font-mono shrink-0" title="仅交互式终端可用">
                TUI
              </span>
            )}
            {partial && (
              <span className="text-[0.6875rem] px-1 py-0.5 bg-warning/10 text-warning rounded font-mono shrink-0">
                partial
              </span>
            )}
            {blocked && (
              <span className="text-[0.6875rem] px-1 py-0.5 bg-error/10 text-error rounded font-mono shrink-0">
                仅订阅
              </span>
            )}
            <span className="text-[0.6875rem] px-1 py-0.5 bg-canvas-deep text-ink-ghost rounded font-mono shrink-0">
              {c.source === 'mcp' && c.mcpKind === 'skill' ? 'MCP 技能' : (TYPE_LABELS[c.source] || TYPE_LABELS.other)}
            </span>
          </button>
        );
      })}
    </div>
  );
}
