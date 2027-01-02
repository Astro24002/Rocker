# Rocker 文档中心

[English](../README.md) · [简体中文](../README.zh-CN.md) · [产品路线](product-roadmap.md) · [开发规范](../CONTRIBUTING.md) · [发布手册](maintenance/release-process.md)

## 按任务查找

| 我要做什么 | 从这里开始 | 需要核对什么 |
| --- | --- | --- |
| 安装、升级或首次连接 | [使用说明](../README.zh-CN.md) | [v0.9.0 已发布能力与限制](releases/v0.9.0-notes.md) |
| 调查故障 | [问题台账](maintenance/2026-12-22-legacy-audit.md) | [缺陷模板](../.github/ISSUE_TEMPLATE/bug.md)，仅附脱敏证据 |
| 核对 v0.9.0 发布 | [发布复核](releases/v0.9.0-verification.md) | 对照冻结提交、长测、安装包摘要与例外 |
| 判断下一版做什么 | [产品路线](product-roadmap.md) | 当前阻断项优先；设计稿不等于承诺交付 |
| 查找设计与实施依据 | [设计索引](design/README.md) | [设计稿](design/specs/)解释取舍，[实施计划](design/plans/)记录步骤；实际结果查发布记录 |
| 修改连接、传输或存储 | [架构与源码导航](architecture.md) | [开发规范](../CONTRIBUTING.md)、[PR 检查单](../.github/pull_request_template.md) |
| 验证候选版本 | [发布手册](maintenance/release-process.md) | [原生与外部主机检查单](releases/v0.8.1-native-acceptance-checklist.md)、[工作流](../.github/workflows/build.yml) |

## 如何读验证记录

以版本标签和被测提交识别源码。不要将同名版本下的不同工作树、不同平台或不同运行次数合并成一次通过。

- **已发布**：看对应版本的 `releases/v<版本>-notes.md`。例外发布只说明当次决定，未执行项仍是 `NOT RUN`。
- **主干维护**：[v0.9.1 收尾复核](releases/2027-01-02-v0.9.1-closeout.md)记录导入后各入口的认证差异和待验条件，不是发布准入。
- **发布前验证**：查看 [v0.9.0 收尾复核](releases/2027-01-02-v0.9.0-closeout.md)的提交与环境。Linux 本机回环不等同于 Windows/macOS 安装或授权外部主机验收。
- **历史基线**：[v0.8.2 集成复核](releases/2026-12-25-v0.8.2-integration.md)与[早期 PF 验证记录](releases/2026-12-22-v0.8.2-pf-lifecycle-verification.md)。
- **待讨论**：例如 [Scratchpad](design/specs/2026-12-22-rocker-v0.10-scratchpad-design.md)。进入 v0.10 时再作决定。

## 文档维护规则

**代码、文档、测试、发布记录四者同步演进。** 新会话从 [AGENTS.md](../AGENTS.md) 开始，具体交付格式、Git 比较范围和例外见[四项检查规则](maintenance/change-policy.md)。

| 发生变化 | 同一变更中更新 |
| --- | --- |
| 已发布版本、入口、平台、安装或数据行为 | 中英文首页同步；限制与例外写入对应版本说明 |
| 架构、生命周期或存储边界 | 架构说明、源码链接和回归用例 |
| 优先级、缺陷状态、验收结果 | 路线图或问题台账；追加日期、版本或 SHA、环境、首次结果、复测及未执行项 |
| 命令、工作流、分支或发布规则 | 开发规范、发布手册和相应测试；区分本机实现与远端生效状态 |

每份文档只维护自己负责的事实，其他页面用相对链接引用。发布要求以发布手册为准，排期以当前产品路线为准。若文档与实际代码或远端配置冲突，保留证据并修正当前说明，不改写旧验收结论。

## 历史资料

[旧版首页记录](releases/readme-history-through-v0.8.0.md) · [早期架构审计](architecture-audit.md) · [旧版路线与验收索引](product-roadmap-2026-12-18.md) · [早期实施报告](archive/implementation-reports/) · [发布记录](releases/)
