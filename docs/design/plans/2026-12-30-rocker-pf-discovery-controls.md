# PF 探测控件实施与验收

对应[已确认设计](../specs/2026-12-30-rocker-pf-discovery-controls.md)。基线 `51bed1f`：1310px 及以下标签隐藏；中文未配置按钮实测 57×19px，普通开关 86×28px。

1. 在 PortsView 测试中覆盖雷达和文字、同一弹窗两类操作的公共样式与不同语义。用 Electron 回环脚本比对窄窗口标签和实际尺寸。先复现再修复。
2. PortsView 只换详情探测图标；forwarding.css 取消隐藏，窄窗口按组排列。ServicePicker 在现有按钮复用 text-switch，移除 service-picker.css 的独立底色和边框；保留加号和预填处理器。
3. Forest 中英文检查 520、850、1240、1241、1310、1311、1440px，验证标签、筛选、键盘、显示全部、加号与启动行为。保留中英文截图。运行同步检查、完整验证、差异检查和 Linux Electron 本机 SSH 回环；Windows/macOS 及外部主机另验。
4. 回退仅还原上述显示变更及对应断言、文档和待发布记录。不修改共享开关、真实规则或转发租约，无数据迁移。
