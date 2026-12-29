# SFTP 工具栏与终端行高实施计划

按[确认稿](../specs/2026-12-29-sftp-toolbar-terminal-density.md)在 main 实施。范围为渲染层，不变更 IPC、连接所有权和传输队列。

1. 先更新 App、工作区与 TerminalView 回归，记录旧实现的失败。检查本地和远程刷新只调用目标目录、刷新中重复点击、查询与排序保留、开关隔离和重新打开时复位。
2. FilePane 和 PaneHeader 共享右键刷新动作、FileSearch 和 PF 滑块样式。沿用 useLocalDirectory 与所选 SFTP 会话的 RockerBridge 读取路径；保留来源选择、SHA-256 勾选及错误恢复。核对两种入口和中英文无障碍名称。
3. TerminalView 初始化统一行高，移除仅为行高服务的缓冲区切换监听。验证双会话、字号热更新、真实尺寸改变、后台恢复和渲染回退。
4. 同步中英文说明与待发布记录。执行定向测试、`npm run check:sync`、`npm run verify`、`git diff --check`。用正式组件复核原型各视口、键盘、减少动画和中英文截图；Linux 隔离环境执行 OpenSSH/Electron 回环。Windows/macOS 安装版另验高 DPI、硬件 WebGL、实际目录变动和会话切换。

回退：按主题还原工具栏及配套样式、文案和测试，或恢复原行高和缓冲区监听；无需迁移用户数据。实测与未验事项以待发布记录为准。
