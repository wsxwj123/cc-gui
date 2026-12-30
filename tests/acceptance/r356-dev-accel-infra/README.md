# r356-dev-accel-infra 纯黑盒验收套件

覆盖 `r356`（轻档 · 5 项开发/测试/装机加速基建）的功能效果、性能收益与防 Bug 判别力验证：

- `T01 [R356-01 / B2]`：ESLint 配置哈希绑定 `$TMPDIR` 缓存封装（热缓存加速、零工作树污染、配置/违规不吞错、`--no-cache` 全量校验）
- `T02 [R356-02 / B5]`：`usage-stats.js` 定时预热 `.unref()` 消除 10s 退出挂起 + `run-units-parallel.mjs` 独立沙箱 LPT 并发池（结果等价、零吞错、超时强杀防孤儿）
- `T03 [R356-03 / A5]`：`check-static-safety-gate.mjs` 差量 AST 静态安全前置闸（自检 + 0 误报 + 5 类必败反例 100% 拦截）
- `T04 [R356-04 / A7]`：`check-parallel-lock.sh` 并行分支三点差校验 + 独立锁文件（跨分支合流 0 假阳性 + 篡改自己/他人/历史测试 100% 拦截）
- `T05 [R356-05 / B9]`：`prepare-prod-modules.mjs` 生产依赖闭包安全投影（零误删全部 `dependencies` 可真实加载 + 剥离 devDependencies + 不伤原 `node_modules`）与本机装机脚本同卷快备/失败回滚校验

## 运行命令

```bash
bash tests/acceptance/r356-dev-accel-infra/run.sh
```
