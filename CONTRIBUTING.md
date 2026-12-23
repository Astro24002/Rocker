# Rocker 开发规范

**代码、文档、测试、发布记录四者同步演进。** 新会话先读 [AGENTS.md](AGENTS.md)。实现变更必须在同一 PR 中提交对应说明、测试和[待发布记录](docs/maintenance/change-policy.md)。

[文档中心](docs/README.md) · [架构与源码导航](docs/architecture.md) · [PR 检查单](.github/pull_request_template.md) · [发布手册](docs/maintenance/release-process.md)

## 从哪里开始

新工作从 `origin/develop` 开分支，PR **显式选择 develop**。默认分支 `main` 跟踪生产基线，不作为日常开发分支。先核对 [发布手册](docs/maintenance/release-process.md) 和 [问题台账](docs/maintenance/2026-12-22-legacy-audit.md)。

| 分支 | 允许的变更 | 合入方式 |
| --- | --- | --- |
| `feature/<主题>`、`fix/<问题>`、`chore/<主题>` | 单个功能、缺陷或工具变更 | 目标 develop，一个 PR 一个可独立回退的变更 |
| `develop` | 已验证的增量集成；不直接发布 | 在此切出 `release/vX.Y.Z` |
| `release/vX.Y.Z` | 同一版本的 RC 与正式候选，限阻断修复、版本号、验收记录 | 通过 PR 收敛。发布后原提交合并回 main 和 develop，保留祖先关系 |
| `hotfix/<问题>` | 从当前生产标签切出，最小化线上紧急修复 | 进入下一补丁版本的 release 分支；验证并发布后同样合并回 main 和 develop |
| `main` | 已发布稳定源码 | 只接收已验证的生产基线，不混入开发功能 |

`main`、`develop`、`release/*` 禁止强推和删除。PR 是协作规范，不要求他人审批；单人维护也要完成自审。不要在共享分支 rebase，回退使用新的修复或 revert PR。未获明确授权不推送 main、不打标签、不发布。

## 代码与目录约定

- 代码按职责归属：[主进程与 preload](electron/)、[渲染层](src/)、[验证与发布脚本](scripts/)。模块测试就近放置，跨模块和仓库规则测试放在 [tests/](tests/)。目录边界见[架构说明](docs/architecture.md)。
- TypeScript 使用[严格模式](tsconfig.json)，跨进程数据先校验再使用，不用 `any` 或关闭类型检查绕过错误。React 组件和类型用 PascalCase，函数与变量用 camelCase，测试用 `*.test.ts` 或 `*.test.tsx`。
- 新代码遵循所在模块的风格，默认两空格、单引号、无行末分号。不要把无关格式化与功能修改混在一起。类型和测试由 `npm run verify` 检查，命名、风格和职责边界由评审确认。
- [设计与实施计划](docs/design/README.md)按项目主题命名，说明目标、范围、决策和验收。工具生成的执行指令、个人路径、会话缓存和临时报告不入库。贡献者无需安装特定助手或插件。

## 本机开发与验证

准备 Node.js 24.x（至少 24.15）、npm 10+ 和含历史标签的完整仓库。开发版可能与安装版共用数据目录，使用独立测试账户和合成数据。以下命令在仓库根目录执行。若分支尚未合入维护脚本，先核对 [package.json](package.json)，不要将缺失的检查记作通过。

| 命令 | 用途 | 不包含 |
| --- | --- | --- |
| `npm ci` | 按锁文件安装依赖 | 不启动应用 |
| `npm run dev` | 启动 Electron 开发窗口 | 不代表安装版行为 |
| `npm test` | 运行默认 Vitest 测试 | 独立 SSH 长测 |
| `npm run build` | 构建主进程、preload 和渲染进程 | 原生安装包 |
| `npm run check:sync` | 按 Git 差异检查四项关联 | 不判断内容语义，不执行测试 |
| `npm run verify` | 四项同步、类型检查、默认测试、构建、历史存储往返 | 依赖审计、SSH 长测、平台验收 |
| `npm run audit:release` | 核对全量审计与渲染层依赖树，见[打包依赖复核](docs/maintenance/release-process.md#打包依赖复核) | 不替代生产依赖审计或安装包复核 |
| `npm run test:soak -- --duration-ms=60000` | 本机回环重连短测，默认客户端和测试服务同进程 | 60 秒不足以判断 RSS 增长 |
| `npm run test:soak -- --isolate-fixture --duration-ms=60000` | 单独进程运行测试服务，分别观察两端内存 | 仅诊断，不能用作发布证据 |

更新依赖时使用 `--registry=https://registry.npmjs.org`，锁文件保留官方源地址及完整性哈希，不提交本地镜像地址。用干净目录验证 `npm ci`，检查被阻止的安装脚本及可选原生模块；不要全局放开远程下载或安装脚本。打包器的临时版本覆盖见[发布手册](docs/maintenance/release-process.md)。

存储测试使用历史标签中的源码和临时数据。如缺少历史，先检查 `git rev-parse --is-shallow-repository`；浅克隆执行 `git fetch --unshallow --tags origin`，完整仓库只需 `git fetch --tags origin`。若标签冲突，停下核对来源，不强制覆盖。

Electron 回环验收把 DOM 条件与异步 IPC 分开。`waitForFunction` 只检查同步条件；等待历史、主机或传输状态时，用 `scripts/verify-electron-local.mjs` 的 `waitForBridge` 串行读取实际结果。条件要明确返回 `true`；IPC 异常立即报告，未满足或请求悬挂默认 10 秒失败。不要用固定休眠代替结果检查。

## 每个 PR 的完成条件

1. 写明复现、影响、优先级、验收标准及不做的事。故障修复先保留失败证据，再加回归用例；不把偶发失败靠重跑改写成首轮通过。
2. 明确哪些说明会受到影响，按[文档维护规则](docs/README.md)同步更新。检查相对链接和命令，未发布的行为不写进正式版使用说明。
3. `git diff --check`、`npm run verify`，改依赖或打包时加 `npm run audit:release`。新增依赖须说明随包范围及必要性。CI 另外执行生产审计。
4. SSH、PF、SFTP 或窗口变更补同目标多会话、窗口所有权、取消、故障和释放测试。可用隔离 Linux 环境时构建后运行 `node scripts/verify-openssh-local.mjs --agent --electron`。不在日志、Issue 或测试夹具中留下真实主机、密钥或用户路径。
5. 变更存储先验证旧数据升级、异常中断和回退；UI 变更附中英文截图及窄窗口、键盘检查。记录未执行项和原因，确认没有无关差异后再合入。提交标题建议 `fix(hosts): ...`、`test(ssh): ...`、`ci(release): ...`。
6. 改动发布脚本时，用模拟命令验证新建、续传、已发布重试和[说明不一致时停止](docs/maintenance/release-process.md#异常与回退)。不要用真实标签、草稿或安装包发布来测试。
