# 远程服务弹窗实施与验收

对应[已确认的设计](../specs/2026-12-27-pf-service-discovery.md)。

1. 先在 PortsView 测试中复现旧版缺少弹窗的问题。验证主机及地址隔离、独立过滤、重试、状态变化和关闭重开。
2. 从 forwardingList 移除底部发现列表。独立弹窗使用 usePortDiscovery 的结果和完整规则集，复用 ForwardingRow 的文字开关、useForwarding 并发保护和原编辑器。补中英文文案及响应式表格。
3. 更新 Electron 回环验收，覆盖无终端探测、预填、保存并启动、弹窗内停启和关闭后转发可用。浏览器复核中英文窄窗、滚动、键盘和空状态。
4. 同步首页、架构与变更记录，执行 check:sync、verify、git diff --check 和 OpenSSH/Electron 回环。按发布手册核对候选分支及自动门禁。
5. 回退时撤销本主题代码、样式、测试及说明。保留转发配置和已有租约，已发布标签不移动。
