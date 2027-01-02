# Rocker 开发规范

**代码、文档、测试、发布记录四者同步演进。** 新会话先读 [AGENTS.md](AGENTS.md)。实现变更必须在同一次交付中包含对应说明、测试和[待发布记录](docs/maintenance/change-policy.md)。

[文档中心](docs/README.md) · [架构与源码导航](docs/architecture.md) · [PR 检查单](.github/pull_request_template.md) · [发布手册](docs/maintenance/release-process.md)

## 从哪里开始

[发布手册](docs/maintenance/release-process.md) · [问题台账](docs/maintenance/2026-12-22-legacy-audit.md)。`main` 是最新集成代码，不代表线上版本。线上问题以已发布的版本标签复现。不再维护 develop。

| 分支 | 从哪里创建 | 合入方式 |
| --- | --- | --- |
| `main` | 唯一长期开发主干 | 日常功能和常规修复直接在 `main` 开发，自审并验证后提交、推送，无需 PR |
| 临时分支，如 `feature/<主题>` | `origin/main` | 大型重构、实验或并行任务需要隔离时使用，验证后合回 main，可选 PR |
| `release/vX.Y.Z` | 已验证的 main 提交 | 同一条线准备 RC 和正式版，只接收版本修复、元数据和验收材料 |
| `bugfix/vX.Y.Z/<主题>` | `origin/release/vX.Y.Z` | PR 回同一发布分支，再从 main 切工作分支移植修复并提 PR，关联两份 PR |

发布修复应尽快同步到 main，不等整版发布。只移植修复及对应文档、测试和变更记录，不把旧版本号或验收决定带回主干。正式标签不可重用；已发布版本的后续修复要准备新补丁版本。

## 日常开发

1. 确认工作树和未提交改动，执行 `git fetch origin main`，核对 `git status -sb`。本地仅落后且工作树干净时用 `git merge --ff-only origin/main` 对齐。已有本地提交时检查其归属和推送范围。
2. 按下方完成条件自审和验证，按可独立回退的主题提交。推送前核对 `git diff --check origin/main..HEAD`、`git log --oneline origin/main..HEAD` 和 `npm run check:sync`。确保本次验证覆盖实际提交的文件。
3. 执行 `git push origin main`，核对远端 SHA 和对应的 Actions 结果。远端已前进时先取回、整合并重新验证。CI 失败时用后续提交修复或撤销，在通过前暂停从该提交切发布分支。

`main`、`release/*` 禁止强推和删除。不改写共享历史。临时分支在确认合并、无独有工作后清理。遵从当次仅本地或暂不推送的要求。打标签和发布仍需单独授权。

## UI 提案、确认与实施

- 每次调整产品 UI 或可见交互，先打开浏览器原型供用户检查，不能先改产品页面再请用户验收。提供可操作控件、视口尺寸、语言和主题说明。原型只代表演示数据时要明确标注。
- 在用户确认之前，工作范围只有原型和必要的原型调整。暂不编写该功能的设计/实施文档，也不修改正式产品 UI。
- 得到确认后，先分别新增设计说明和实施计划并核对彼此一致，再开始正式实现。设计文档记录原型入口、确认版本、范围、不做事项、状态和交互规则。计划记录组件与数据来源、阶段、测试、原生验收和回退。四项同步发布记录在实际代码变更时同一交付追加，不将原型或未实施的计划说成已交付。
- 修改 UI 的实现、主题或交互时，附对应版本的中英文浏览器截图并复验窄窗口和键盘行为。原型和截图不能取代真实 IPC、Electron、本机 SSH/SFTP/PF 或操作系统验收。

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

`npm run test:storage` 使用历史标签源码和临时 JSON，覆盖 v0.7.2、v0.8.0、v0.8.1 RC4–12、v0.8.1 和 v0.9.0。当前版本写入后，旧版读取并改写，再由当前版本重读。v0.9.0 必须保留选中复制、系统探测、保活间隔和终端类型的自定义值；更早的版本重写时不保留这些字段。此检查不运行安装器或系统凭据服务。

如缺少历史，先检查 `git rev-parse --is-shallow-repository`；浅克隆执行 `git fetch --unshallow --tags origin`，完整仓库只需 `git fetch --tags origin`。若标签冲突，停下核对来源，不强制覆盖。

Electron 回环验收把 DOM 条件与异步 IPC 分开。`waitForFunction` 只检查同步条件；等待历史、主机或传输状态时，用 `scripts/verify-electron-local.mjs` 的 `waitForBridge` 串行读取实际结果。条件要明确返回 `true`；IPC 异常立即报告，未满足或请求悬挂默认 10 秒失败。不要用固定休眠代替结果检查。

会话关闭测试要区分“侧栏会话已出现”和“端口转发查询已完成”。在 jsdom 中，可用受控 Promise 分别模拟已得到空列表和查询尚未返回两种场景。后者会触发原生确认，应明确模拟取消和确认并检查两次操作后的会话及近期列表，避免依赖机器速度。

## 每次变更的完成条件

1. 写明复现、影响、优先级、验收标准及不做的事。故障修复先保留失败证据，再加回归用例；不把偶发失败靠重跑改写成首轮通过。
2. 明确哪些说明会受到影响，按[文档维护规则](docs/README.md)同步更新。检查相对链接和命令，未发布的行为不写进正式版使用说明。
3. `git diff --check`、`npm run verify`，改依赖或打包时加 `npm run audit:release`。新增依赖须说明随包范围及必要性。CI 另外执行生产审计。
4. SSH、PF、SFTP 或窗口变更补同目标多会话、窗口所有权、取消、故障和释放测试。可用隔离 Linux 环境时构建后运行 `node scripts/verify-openssh-local.mjs --agent --electron`。不在日志、Issue 或测试夹具中留下真实主机、密钥或用户路径。
5. 变更存储先验证旧数据升级、异常中断和回退；UI 变更附中英文截图及窄窗口、键盘检查。记录未执行项和原因，确认没有无关差异后再合入。提交标题建议 `fix(hosts): ...`、`test(ssh): ...`、`ci(release): ...`。
6. 改动发布脚本时，用模拟命令验证新建、续传、已发布重试和[说明不一致时停止](docs/maintenance/release-process.md#异常与回退)。不要用真实标签、草稿或安装包发布来测试。
