# r341-layered-turn-scrubber 验收测试套件

验证 Antigravity 风格分层折叠回合刻度条（图 1–3）：
- 长会话（45 轮）近焦点处呈现独立圆点、远端回合按组折叠为竖向短线条带（带上下导航箭与焦点高亮）；
- 悬停圆点弹出单回合预览浮卡（提问标题 + AI 回复摘要 + `序号/总数`）；
- 悬停短线条带弹出回合组预览浮卡（时间范围 + 回合数 + 组内时间/提问列表），点击短线条带跳到该组并展开为圆点，点击列表项精准滚动到目标回合；
- 短会话（4 轮）全部显示圆点不折叠，支持键盘上下键步进与点击跳转。

## 运行命令

```bash
bash tests/acceptance/r341-layered-turn-scrubber/run.sh
R341_BROWSER=webkit bash tests/acceptance/r341-layered-turn-scrubber/run.sh
```
