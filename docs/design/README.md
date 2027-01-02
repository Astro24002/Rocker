# Rocker 设计与实施计划

[文档中心](../README.md) · [产品路线](../product-roadmap.md) · [现行架构](../architecture.md) · [维护台账](../maintenance/2026-12-22-legacy-audit.md)

按主题查找设计依据。开发顺序以当前路线和维护台账为准；旧计划中的版本、勾选框和命令只反映当时的安排。

## UI 变更先行流程

所有产品页面、导航、表单、卡片、样式和可见交互变更都采用“浏览器原型、用户确认、设计定稿、实施计划、正式开发”的顺序。

1. 开工先展示可访问的浏览器原型，并说明视口、语言、主题和数据是否为演示数据。优先让用户真实操作。原型中的 SSH、SFTP、PF、凭据、传输和连接状态不代表后端实现。
2. 等待用户确认后，才把确认内容分别记录到 `specs/` 和 `plans/`。需求未确认时只维护原型，不写功能设计或实施计划，不改正式产品页面。
3. 两份文档都确认后再写代码。实现不得悄悄改变确认过的主要视觉或交互。必须改变时先更新浏览器原型并再次确认，再同步修订文档。
4. 代码完成后保存确认视口下的实际应用中英文截图，做窄窗口和键盘复查。Electron 原生窗口、文件选择器、连接和任务仍需独立验证。

设计文件命名和内容按本索引的约定执行。临时预览注明入口和清理条件。线上公开交互页面不能单独作为实现证据。

| 主题 | 设计依据 | 实施或验证 |
| --- | --- | --- |
| 点击 SSH 会话后输入 | [Click & type](specs/2027-01-02-terminal-click-focus.md) | [实施计划](plans/2027-01-02-terminal-click-focus.md)，v0.9.0 |
| Windows 安装与更新 | [识别和更新行为](specs/2026-12-31-windows-installer.md) | [实施计划](plans/2026-12-31-windows-installer.md)，v0.9.0 |
| 独立 SFTP 跨主机复制 | [冲突与目录合并](specs/2026-12-30-sftp-remote-copy.md) | [实施计划](plans/2026-12-30-sftp-remote-copy.md)，v0.9.0 |
| 通用下拉框与终端字体 | [五款字体与控件](specs/2026-12-30-rocker-select-fonts.md) | [实施计划](plans/2026-12-30-rocker-select-fonts.md)，v0.9.0 |
| SSH 远端复制 | [OSC 52 只写剪贴板](specs/2026-12-30-rocker-osc52.md) | [实施与验收](plans/2026-12-30-rocker-osc52.md)，v0.9.0 |
| PF 探测控件 | [雷达入口与未配置按钮](specs/2026-12-30-rocker-pf-discovery-controls.md) | [实施与验收](plans/2026-12-30-rocker-pf-discovery-controls.md)，v0.9.0 |
| PF 总览与 SFTP | [文字开关与外部拖放](specs/2026-12-29-pf-overview-sftp-drop.md) | [实施与验收](plans/2026-12-29-pf-overview-sftp-drop.md)，v0.9.0，实机待验 |
| Forest 配色 | [中性黑终端、柔和绿字与石墨灰工作区](specs/2026-12-29-rocker-forest-terminal.md) | [实施与验收](plans/2026-12-29-rocker-forest-terminal.md)，v0.9.0，实机待验 |
| Forest 字重 | [常规字分色描边、粗体无描边](specs/2026-12-29-forest-regular-ink.md) | [实施与验收](plans/2026-12-29-forest-regular-ink.md)，v0.9.0 |
| SSH 终端设置 | [字体预览、复制与多行粘贴](specs/2026-12-28-rocker-terminal-settings.md) | [实施与验收](plans/2026-12-28-rocker-terminal-settings.md)，v0.9.0，实机待验 |
| SFTP 工具栏与终端行高 | [独立刷新、隐藏文件开关、搜索与统一行高](specs/2026-12-29-sftp-toolbar-terminal-density.md) | [实施与验收](plans/2026-12-29-sftp-toolbar-terminal-density.md)，v0.9.0 |
| 终端网格与字号 | [WebGL 回退与字号范围](specs/2026-12-29-terminal-grid.md) | [原计划](plans/2026-12-29-terminal-grid.md)，行高切换策略已由上项替代 |
| 功能区 SFTP | [路径与 Windows 此电脑](specs/2026-12-28-sftp-path.md) | [实施与验收](plans/2026-12-28-sftp-path.md)，v0.9.0 |
| 功能区 SFTP | [独立选栏、检索与日期](specs/2026-12-28-sftp-standalone.md) | [实施与验收](plans/2026-12-28-sftp-standalone.md)，v0.9.0 |
| PF 搜索 | [配置计数、隐藏命中与弹窗搜索](specs/2026-12-28-pf-search.md) | [实施与验收](plans/2026-12-28-pf-search.md)，v0.9.0 |
| PF 远程服务 | [探测弹窗与状态列](specs/2026-12-27-pf-service-discovery.md) | [实施与验收](plans/2026-12-27-pf-service-discovery.md)，v0.9.0 |
| PF 主机详情 | [区间筛选与文字开关](specs/2026-12-27-pf-detail.md) | [实施与验收](plans/2026-12-27-pf-detail.md)，v0.9.0 |
| Windows 标题栏与多屏窗口 | [手势和显示器选择](specs/2026-12-27-rocker-window-titlebar.md) | [实施与验收](plans/2026-12-27-rocker-window-titlebar.md)，v0.9.0 |
| Hosts 单文件导入 | [导入与纠错](specs/2026-12-29-rocker-import-hosts.md) | [实施与验收](plans/2026-12-29-rocker-import-hosts.md)，v0.9.0 |
| Hosts 主机管理与 SSH 快速连接 | [已确认的交互与验收范围](specs/2026-12-26-rocker-hosts-quick-connect.md) | [实施与验收](plans/2026-12-26-rocker-hosts-quick-connect.md)，v0.9.0 |
| 进程与连接边界 | [架构升级](specs/2026-12-17-rocker-v0.8.2-architecture.md) | [本机验证](../releases/2026-12-17-v0.8.2-local-verification.md) |
| SSH 与文件传输 | [可靠性](specs/2026-12-17-rocker-ssh-and-transfer-reliability.md) | [分批实施](plans/2026-12-17-rocker-ssh-and-transfer-delivery.md) |
| 会话侧栏与附属文件视图 | [交互决策](specs/2026-12-20-rocker-session-sidebar-design.md) | [实施计划](plans/2026-12-20-rocker-session-sidebar-implementation-plan.md) |
| 端口转发 | [总览与详情](specs/2026-12-20-rocker-port-forwarding-design.md) | [实施计划](plans/2026-12-20-rocker-port-forwarding-implementation-plan.md) |
| v0.8 可靠性 | [验收用例](specs/2026-11-03-rocker-v0.8-reliability-design.md) | [原生验收清单](../releases/v0.8.1-native-acceptance-checklist.md) |
| Scratchpad | [临时便笺草案](specs/2026-12-22-rocker-v0.10-scratchpad-design.md) | v0.10 再讨论，未安排实施 |

新增文件使用 `YYYY-MM-DD-rocker-<topic>.md`，放在 [specs/](specs/) 或 [plans/](plans/)。设计说明问题、范围、决策和未决项，计划说明步骤、测试和回退。两者使用相对链接互引。实际验收和发布结论放在 [releases/](../releases/)，[早期任务报告](../archive/implementation-reports/)仅供追溯。
