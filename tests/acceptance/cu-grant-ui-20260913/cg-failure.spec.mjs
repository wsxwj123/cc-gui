// CG-R03 / CG-R04 / CG-R05 / CG-R11：旧引擎依赖 venv + cu_helper.py 的失败路径
// （运行时未就绪 CU_RUNTIME_UNAVAILABLE、helper 卡住 CU_TIMEOUT、helper 输出非 JSON、候选区未就绪手填）。
// r250 起旧引擎被 cua-driver 取代，不再有 venv/cu_helper.py，这些错误码与失败形态在 INTERFACE §8
// 中没有对应物（新驱动缺失/无效的失败路径由 r250-cu-embed 的 H02 覆盖）。四条旧用例已删除；保留本文件与注释。
