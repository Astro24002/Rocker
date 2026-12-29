# Forest 配色实施与验收计划

以[确认的配色](../specs/2026-12-29-rocker-forest-terminal.md)为准。基线 `2575a4e`，实施步骤如下。

1. 在 `src/styles/ui-quality.test.ts` 与终端主题测试中覆盖 Forest 前景、背景及作用域，替换旧工作区色值断言，先记录旧值下的失败。检查 Electron 验证脚本中依赖旧颜色的断言。
2. 在 `src/styles/tokens.css` 分离终端默认前景与品牌色，在 `forest.css` 对齐侧栏、工作区和卡片。核对 `layout.css`、`components.css` 的标题栏与选中态接缝。沿用 `readRockerTerminalTheme` 和现有 xterm 主题更新流程；不重建终端，不改 IPC、存储或主题 ID。
3. 对照设计中的中英文视口，检查键盘焦点、文本选区、ANSI 颜色、日志、备用屏幕和 DOM 回退。切换终端、附属 SFTP、功能页及使用 Paper、Dracula 覆盖的主机，确认无错色、断层或会话重连。复核设置预览及独立窗口，保留客户端截图。
4. 实现时同步中英文使用说明和待发布记录，执行 `npm run check:sync`、`npm run verify`、`git diff --check`。另做 Linux Electron/OpenSSH 回环，记录 Windows、macOS 原生及硬件 WebGL 实测或未验情况。

回退时一并还原主题样式、断言和说明，追加回退记录。无需用户迁移配置。

## 2026-12-29 本机验收（未发布）

- 旧样式下两项断言失败：默认背景为纯黑、前景引用品牌绿，侧栏仍用旧色。集中定义 Forest 色值后，标题栏、侧栏和 SFTP 直接沿用布局层的主题变量，设置预览不再覆盖卡片背景。没有改动 React、PTY 或存储。
- Linux Chromium，中文 1440×840 软件 WebGL、英文 900×840 禁用 WebGL 的 DOM 回退。使用实际渲染层和演示数据检查普通输出、长日志、选区、备用屏幕、功能页、附属 SFTP、键盘焦点与输入。默认文字与背景对比度 7.19:1，工作区正文 9.36:1，卡片次要文字 5.10:1。显式 RGB 背景保留。
- 首次从附属 SFTP 返回 SSH，减少动态效果模式下标题栏和侧栏有一帧旧底色。逐帧定位到全局 `0.01ms` 过渡；新增用例先失败，禁用 Forest 衔接处过渡后定向 21 项通过，两种模式首帧均为中性黑。Paper、Dracula 主机覆盖仍生效；Paper 减少动态效果时既有的一帧过渡未改。
- Linux Electron/OpenSSH 回环验证真实 PTY 的 ANSI 绿、蓝和重置后柔和绿、18→15→18px 行高、设置独立窗口、主题切换后原有输出和会话、附属 SFTP 标题栏和选中态。浏览器演示不作为真实连接证据。
- Windows/macOS 实机、硬件 WebGL 和授权外部主机尚未验证。本次未运行独立长测。
