# PF 总览与外部上传实施及验收

基线 `aa2e135`，对应[交互范围](../specs/2026-12-29-pf-overview-sftp-drop.md)。

1. 用 PortsView、App 与 SFTP 工作区测试复现独立开关、旧菜单及外部 File 无路径。覆盖忙碌、错误、失效主机与双远程目标路由。
2. 复用 ForwardingSwitch 和 ForwardingEditor，收回旧菜单列宽，保留详情入口和编辑操作、删除确认、键盘焦点及最近三条快照。
3. 在隔离 preload 中同步解析系统 File；不经 IPC 传 DOM 对象，不暴露 Electron 模块。SftpWorkspacePage 按实际栏和连接状态判断，交由原有 chooseUpload、上传选择和主进程任务队列处理，不新建通道或读取文件内容到页面。
4. 中英文、窄窗和键盘复验，运行 check:sync、verify、diff 检查；Linux Electron/OpenSSH 使用隔离磁盘文件验证上传内容和归属。原生 Explorer / Finder 手动拖入需单独验收。

回退按功能一起还原其渲染层、preload、断言和文档，追加回退记录；无需迁移本地数据。

## 2026-12-29 验收记录

- 旧版首轮 6 项聚焦检查中 5 项失败，详情页对照通过。改动后 `npm test -- --run src/features/ports/PortsView.test.tsx src/features/workspace/WorkspaceLandingViews.test.tsx src/app/App.test.tsx` 194 项通过。包含总览与详情启停防重、错误重试、挂起恢复、编辑删除、不可重绑，外部文件批量解析、无路径拒绝、Local 拦截与双远程路由。
- Chromium 正式渲染器 + 浏览器示例数据，Forest 中文 1440×840、800×840，英文 1800×840、800×840：文字开关完整，无旧菜单或额外开关；远程端口 Enter 打开编辑，Esc 后焦点返回。浏览器不提供原生文件路径。
- `node scripts/verify-openssh-local.mjs --agent --electron`（设置 `ROCKER_PLAYWRIGHT_CORE` 指向本机 Playwright Core 入口）：Linux 无头 Electron 通过 Chromium 文件拖放事件传入磁盘路径，测试隔离 preload 与真实 OpenSSH 回环。`ROCKER_SFTP_DROP=PASS`：会话右栏一次拖入带空格文件和嵌套目录，核对目标子目录内两份内容。`ROCKER_SFTP_DUAL_DROP=PASS`：双远程右栏持焦，左栏产生完成任务，右栏没有任务，左侧目标内容正确。`ROCKER_PF_TEXT_SWITCH=PASS` 并检查总览运行态、转发连通与切页保活。
- 未模拟 Explorer / Finder 的原生拖动手势。Windows、macOS 安装版及授权外部主机仍需分别复查。没有改变 SSH 连接、任务存储或 PF 主进程生命周期。
- `npm run check:sync`、`npm run verify`、`git diff --check` 通过。1540 项测试通过，1 项独立 SSH 长测按默认配置跳过，类型检查、构建和历史存储兼容通过。
