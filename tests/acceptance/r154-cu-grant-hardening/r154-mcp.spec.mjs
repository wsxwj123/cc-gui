// M1-M6：旧引擎 MCP 工具面（window_list/left_click/type/cursor_position 的 CU_APP_NOT_ALLOWED、
// CU_SCREEN_SCOPE_REQUIRED、CU_STALE_SNAPSHOT 与 capabilities.screenScope）在禁止名单上的效果。
// r250 起旧引擎被 cua-driver 取代，这些工具名、错误码与字段均已删除；禁止应用的过滤改由驱动侧清单执行，
// 新接口下没有与这些旧断言等价的可观测面（新套件的授权/禁止项断言见 r250-cu-embed）。六条旧用例已删除；保留本文件与注释。
