# r328c-r2-pricing-compat 验收套件

闭环 `r328c` 独立审查 R1 提出的 1 项重要与安全健壮边界：
- `T01`：`PRESET_SOURCES` 全量（69 条）的 `billingMode` 严守既有四值闭集 `['payg', 'subscription', 'points', 'contract']`，且本地模型预设继续标 `planOnly: true`；
- `T02`：`matchPresetByBaseURL` 仅接受 `http:`/`https:` 协议（拒 `ws:`/`ftp:`/`file:`），且全部 69 条预设均满足 `r.preset.id === p.id`，`/v2/coding-extra` 不误命中 `qianfan-coding`，回环显式默认端口 `:80`/`:443` 不误撞本地预设；
- `T03`：`provider-quota` `pickCandidates` 对带尾点 FQDN `https://api.minimax.cn./v1` 正确归入 `minimax` 同源分支，不偏轨落入 `oneapi`。

```bash
bash tests/acceptance/r328c-r2-pricing-compat/run.sh
```
