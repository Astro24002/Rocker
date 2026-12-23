# Rocker 设计与实施计划

[文档中心](../README.md) · [产品路线](../product-roadmap.md) · [现行架构](../architecture.md) · [维护台账](../maintenance/2026-12-22-legacy-audit.md)

按主题查找设计依据。开发顺序以当前路线和维护台账为准；旧计划中的版本、勾选框和命令只反映当时的安排。

| 主题 | 设计依据 | 实施或验证 |
| --- | --- | --- |
| 进程与连接边界 | [架构升级](specs/2026-12-17-rocker-v0.8.2-architecture.md) | [本机验证](../releases/2026-12-17-v0.8.2-local-verification.md) |
| SSH 与文件传输 | [可靠性](specs/2026-12-17-rocker-ssh-and-transfer-reliability.md) | [分批实施](plans/2026-12-17-rocker-ssh-and-transfer-delivery.md) |
| 会话侧栏与附属文件视图 | [交互决策](specs/2026-12-20-rocker-session-sidebar-design.md) | [实施计划](plans/2026-12-20-rocker-session-sidebar-implementation-plan.md) |
| 端口转发 | [总览与详情](specs/2026-12-20-rocker-port-forwarding-design.md) | [实施计划](plans/2026-12-20-rocker-port-forwarding-implementation-plan.md) |
| v0.8 可靠性 | [验收用例](specs/2026-11-03-rocker-v0.8-reliability-design.md) | [原生验收清单](../releases/v0.8.1-native-acceptance-checklist.md) |
| Scratchpad | [临时便笺草案](specs/2026-12-22-rocker-v0.10-scratchpad-design.md) | v0.10 再讨论，未安排实施 |

新增文件使用 `YYYY-MM-DD-rocker-<topic>.md`，放在 [specs/](specs/) 或 [plans/](plans/)。设计说明问题、范围、决策和未决项，计划说明步骤、测试和回退。两者使用相对链接互引。实际验收和发布结论放在 [releases/](../releases/)，[早期任务报告](../archive/implementation-reports/)仅供追溯。
