// 零依赖纯函数模块：会话 ID 形状白名单（供 session-reader 与 artifact-store 等共享，避免拉入第三方依赖）。

export const SESSION_ID_SHAPE = /^[0-9a-fA-F-]{36}$/;

export function isSessionIdShape(value) {
  return SESSION_ID_SHAPE.test(String(value ?? ''));
}
