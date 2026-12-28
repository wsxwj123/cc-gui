# r334-subagent-workflow-swimlane 黑盒验收测试

验证工作流卡片与右侧 Subagent 监控面板新增的多子代理并行时间线 / 依赖泳道可视化（商业化 #8，轻档）：
- `T01`：工作流卡片「泳道」视图展示多阶段并行泳道、阶段顺序依赖、耗时跨度与阻塞等待，并支持一键点击泳道行跳转子代理详情；
- `T02`：Subagent 监控面板「子代理」区「时间线」视图展示多子代理并行时间线并支持一键跳转对应子代理详情；
- `T03`：缺失时间戳工作流的无 `NaN` 有序降级渲染，以及 280px 窄监控面板零横向溢出；
- `T04`：相邻回归——工作流卡片与监控面板默认仍为「列表」视图，既有展开折叠与「查看」功能保持不变。

## 运行方式

```bash
# 查看用例清单
bash tests/acceptance/r334-subagent-workflow-swimlane/run.sh --list

# Chromium 验收（默认）
bash tests/acceptance/r334-subagent-workflow-swimlane/run.sh

# WebKit 验收
R334_BROWSER=webkit bash tests/acceptance/r334-subagent-workflow-swimlane/run.sh
```
