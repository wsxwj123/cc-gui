import { createContext } from 'react';

// r325b: 单窗格桌面主区融合顶栏左侧纯空 Portal 宿主槽位，
// 供 SessionDetail 与 SubagentView 原地投递面包屑/状态胶囊/操作钮，零状态提升、零 App 整树重渲。
export const TopbarSessionSlotContext = createContext(null);
