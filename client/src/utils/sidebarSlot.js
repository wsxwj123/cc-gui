// 解除 App.jsx <-> UnifiedSidebar.jsx 静态 ESM 循环导入的轻量注册槽：
// main.jsx 在首帧渲染前同步注册 UnifiedSidebar 与 seedNewSessionDefaults，
// 保持 App.jsx 与 UnifiedSidebar.jsx 各自对外导出与源码结构不变。
import React from 'react';

let registeredSidebar = null;
let registeredSeedNewSessionDefaults = null;

export function registerSidebarModule({ UnifiedSidebar: SidebarImpl, seedNewSessionDefaults: seedImpl } = {}) {
  if (typeof SidebarImpl === 'function') registeredSidebar = SidebarImpl;
  if (typeof seedImpl === 'function') registeredSeedNewSessionDefaults = seedImpl;
}

export function seedNewSessionDefaults(draftProjectHash, draftId) {
  if (typeof registeredSeedNewSessionDefaults === 'function') {
    return registeredSeedNewSessionDefaults(draftProjectHash, draftId);
  }
  return undefined;
}

export function UnifiedSidebar(props) {
  if (!registeredSidebar) return null;
  return React.createElement(registeredSidebar, props);
}
