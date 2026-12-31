# 全局下拉框与终端字体

已确认浏览器原型 http://127.0.0.1:5200/ （示例数据，验证后可下线）。[实施计划](../plans/2026-12-30-rocker-select-fonts.md)

- 沿用 Forest 石墨灰。普通选择器保留原生表单语义；39px 高、11px 圆角，弹层 15px 连续圆角，当前项以对勾和绿色标识。字体框高 44px。保留原有 SFTP 来源与 PF 主机切换专用控件。
- 只展示 JetBrains Mono、Cascadia Mono、Fira Code、Source Code Pro、IBM Plex Mono。菜单统一界面字体，不显示来源、前缀或分组。预览和终端用所选字形，字号及描边规则不变。
- 历史同名字体映射到对应内置族，其余系统字体在展示时回退默认 JetBrains Mono。不主动重写旧值，不枚举系统字体；缺失字形仍可由系统补足。
