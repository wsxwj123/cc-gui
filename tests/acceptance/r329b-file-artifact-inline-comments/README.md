# r329b-file-artifact-inline-comments 验收套件

验证右侧文件浏览器预览区与产物抽屉的统一 1A 行内评论交互（悬停/选行/划选 `+` 弹评论框、默认 Enter 攒批打包回填、旁配「直接填入」单条回填、输入法 IME 与 Esc 守卫、跨会话隔离与既有文件/产物功能无回归）。

## 运行方式

```bash
bash tests/acceptance/r329b-file-artifact-inline-comments/run.sh
```

- 默认使用端口段 `6711–6739` 独立隔离后端与临时 `HOME`，不触碰 `6677` 运行中实例。
- 支持通过 `R329B_BROWSER=webkit` 切换 WebKit 引擎运行。
