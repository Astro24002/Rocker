# Rocker 发布手册

[文档中心](../README.md) · [开发规范](../../CONTRIBUTING.md) · [GitHub Actions](../../.github/workflows/build.yml) · [准入脚本](../../scripts/check-release.mjs)

## 已启用与待接入

长期分支仅保留 `main` 与 `release/*`。规则集 `30198306` 的[目标配置](../../.github/rulesets/stable-branches.json)禁止强推和删除，无绕过名单，不强制审批。用 `gh api repos/Astro24002/Rocker/rulesets/30198306` 核对实际生效范围。快照本身不修改远端。

版本标签规则集 `30224886` 已启用。`refs/tags/v*` 禁止更新和删除，无绕过名单，不限制创建。误发版本按新版本修复，不重用标签。用 `gh api repos/Astro24002/Rocker/rulesets/30224886` 与[标签规则快照](../../.github/rulesets/version-tags.json)比对；不要用创建、改写或删除真实标签来测试。

历史：[PR #1](https://github.com/Astro24002/Rocker/pull/1) 将当时的 main（`dd060af`）对齐 v0.8.1。原 develop 的维护集成见[复核记录](../releases/2026-12-25-v0.8.2-integration.md)。迁移时保留提交历史，确认原分支尖端全部可从 main 到达后再退役。旧分支的工作流不随主干更新。

## 从开发到正式版

1. **集成**：日常变更直接在 `main` 开发，本地验证后提交并推送，检查对应提交的 CI。无需 PR。大型重构、实验或并行工作可用临时分支，详见[日常开发](../../CONTRIBUTING.md#日常开发)。
2. **准备候选**：确认版本范围后，从已验证的 `main` 提交切 `release/vX.Y.Z`。创建分支不等于发 RC。后续开发继续进入 main。
3. **发布**：在同一发布分支上依次准备 RC、正式版，各自更新版本与材料、核验对应提交并取得授权。分别推送 `vX.Y.Z-rc.N`、`vX.Y.Z` 标签触发预发布、正式发布。两次都要满足下文准入要求；不把 RC 标签移动为正式版。
4. **修复**：从受影响的 `release/vX.Y.Z` 切 `bugfix/vX.Y.Z/<主题>`，PR 回该发布线。用独立 PR 把适用修复同步到 main，不整线回灌版本号。已发布的标签和资产不变。

[准入脚本](../../scripts/check-release.mjs)校验的是标签指向的提交必须等于远端对应发布分支的尖端，不只比较文件内容。即使 `main` 上的合并提交与发布提交文件树相同，SHA 不同也不能替代。

## 触发矩阵

以下为本工作树的工作流规则。核查某次运行时，以触发提交中的工作流和运行记录为准。

所有触发方式在安装依赖前运行 `npm run check:sync`。代码、文档、测试、发布记录四者同步演进，缺项停止。详见[检查范围与记录格式](change-policy.md)。

| 事件 | 验证 | SSH 测试 / 双平台打包 | 发布 |
| --- | --- | --- | --- |
| PR、main 推送 | 基础 | 不执行 | 否 |
| release/* 推送 | 基础 + 全量审计 | 不执行 | 否 |
| 手动选定分支或标签 | 基础 + 全量审计 | 30 分钟 / 是 | 否 |
| `vX.Y.Z-rc.N` 标签推送 | 上述 + 冻结校验 | 3 分钟 / 是 | 预发布 |
| `vX.Y.Z` 标签推送 | 上述 + 冻结校验 | 30 分钟 / 是 | 正式版 |

基础检查：Node 24、`npm ci`、全量测试、类型检查、构建、历史存储往返、生产依赖中危及以上拦截。生产审计服务不可达时沿用 OSV 回退；全量审计不可用时停止候选。任意严重项以及随包直接依赖、Electron、React、Lucide、xterm 的高危项阻断候选。其他风险逐项评估并记录；新增随包依赖要更新 `scripts/audit-release.mjs`。SSH 任务限 45 分钟，执行步骤 36 分钟；正式版要求零失败、资源回基线、末 5 分钟 RSS 中位数不超过第 5–10 分钟的 1.25 倍，缺样不通过。RC 不给出长测结论。

### SSH 内存复核

- `--release-gate` 独占参数，保持客户端与测试服务同进程。仅接受 `ROCKER_SOAK_SUMMARY`；RC 与正式版时长见上表。每轮清理前的 RSS 进入中位数计算，基准区间为 `[5, 10)` 分钟，正式版末段为 `[25, 30]` 分钟。跨过截止时间才完成的轮次仍检查操作与清理，不用其超时样本补齐末段。分钟日志与退出时的内存不是门槛读数。
- v0.8.2 维护版的 `cycleMemory` 使用同一轮清理前的内存快照。`initial` 为前 5 分钟（不含第 5 分钟，短测只到截止时刻），`baseline`、`final` 与上面的 RSS 窗口完全一致；缺样为 `null`。每段的 `samples` 是实际轮数，`medians` 分别给出 `rss`、`heapTotal`、`heapUsed`、`external`、`arrayBuffers` 的中位数（字节）。分别比较各字段，不相加；初始段只用于了解预热，不参与增长率。隔离服务单列 `fixture.cycleMemory`。3 分钟短测没有基准和末段。
- 复核时先比较两次的轮数、起始和基准读数，再核对末段绝对值、比值以及各分钟清理后的活跃资源。若出现差异，不可用某一轮的基准配另一轮末段。`check-soak-log.mjs` 继续识别此前没有 `cycleMemory` 的日志；提供该字段时会检查分段样本数、读数和与 `rssMedians` 的一致性。旧记录不能补推同轮堆内存，也不能代替新源码实测。
- CI 用 `pipefail` 保留测试退出状态，再执行 `node scripts/check-soak-log.mjs soak.log`。两项都必须成功：汇总在 Vitest 完成断言前输出，单有汇总不能算通过。核对连续分钟记录、每轮一次重连、零失败、清理后转发计数、最终资源回基线和 RSS 比值。重复、截断、混入诊断记录、缺样或错用时长均拒绝。短测的两个中位数和比值必须为 `null`。
- 从 `ssh-soak-<SHA>-<run_id>-<run_attempt>` 下载对应尝试，逐次核对 `soak-source.txt` 中的源码、运行编号、Node 版本以及锁文件、`soak.log` 的 SHA-256，保留首次失败的标准输出和错误。检查提前中断时可能只有部分材料，不得拼接补齐。在对应源码下本机重查默认要求 30 分钟；只有复核已确认的 RC 标签推送时才为检查命令提供原有的 `GITHUB_EVENT_NAME=push` 和 `GITHUB_REF=refs/tags/vX.Y.Z-rc.N`。另查原运行的退出状态，日志检查不证明来源或进程正常退出。
- 排查波动时在同一源码和环境分别执行 `npm run test:soak` 与 `npm run test:soak -- --isolate-fixture`，默认各 30 分钟。保留首次和重跑日志，比较轮数、重连、清理后计数及分段读数。隔离模式只输出 `ROCKER_SOAK_DIAGNOSTIC` 汇总：`rssMedians` 是客户端测试进程，`fixture.rssMedians` 是测试服务子进程；分钟记录的 `memory` 和 `fixtureMemory` 分别含 RSS、堆和外部内存，单位字节。两个进程各自含 Node 运行时，客户端还含 Vitest，不能简单加减或当作已安装 Electron 的占用。
- 两种模式都使用相同的双 PTY、受限 exec、转发、断线恢复和逐轮清理流程。隔离模式会增加进程通信开销，不能用它的结果替代发布测试，也不能仅凭短测判断内存泄漏。

### 打包依赖复核

1. 在锁文件所在目录运行 `npm audit --omit=dev --audit-level=moderate --registry=https://registry.npmjs.org`。仅服务不可达时使用 `node scripts/audit-production.mjs` 回退；查询必须覆盖非空生产清单的每个包与版本。OSV 返回异常、分页未完成或存在公告都不能放行。不要用回退覆盖 npm 已报告的风险。
2. `npm run audit:release` 另查含开发依赖的完整报告，逐级核对严重程度计数。Electron 二进制单独检查；React、React DOM、Lucide 和 xterm 从锁文件递归解析依赖、必需的 peer 及已安装的可选依赖，包括标为开发依赖的 `scheduler`。缺必需节点时停止。Electron 安装工具不因此视为客户端运行库。新增渲染入口或改变打包方式时要核对产物并同步入口清单；锁文件检查不能证明最终安装包的内容。
3. 打包链告警需记录受影响包、直接公告、使用范围和复核结果。核对 `npm ls plist tar minimatch --all` 与 `npm audit --include=dev --json --registry=https://registry.npmjs.org` 的 `via`，不要把依赖包数当作公告数。只使用可信构建输入和隔离的构建环境。上游修复后在干净目录验证安装、构建、各架构制品和升级回退，再更新结论。

维护分支只对 `app-builder-lib@26.15.3` 子树中匹配 `semver@~7.7.3` 的依赖覆盖到 `7.8.6`，不覆盖其他主版本。更新打包器时先检查能否移除此覆盖，复核 `npm ls semver --all`、双范围审计、RC/正式版渠道解析及双平台打包。不要用 `npm audit fix --force` 降级打包器。剩余告警、干净安装结果见[维护台账第 10 节](2026-12-22-legacy-audit.md)。

## 本机打包与演练

仅在对应平台执行。产物位于 `release/`，目标由 [electron-builder.yml](../../electron-builder.yml) 定义。本机打包不发布，不等于签名、公证或安装验收通过。

| 平台 | 命令 | x64 和 arm64 各自产物 |
| --- | --- | --- |
| Windows | `npm run dist:win` | NSIS `.exe` |
| macOS | `npm run dist:mac` | `.dmg` 和 `.zip` |

### Windows 安装器回归（v0.9.0 发布线，未发布）

首次安装默认仅当前用户，也可选择所有用户。只有首次安装显示目录页，静默新装指定的目标目录须以 Rocker 为末级。手动更新、修复沿用已有范围和路径，安装记录冲突、旧盘不可访问和降级须在卸载前停止。同版本且主程序和应用资源可读、非空时直接退出。详见[安装行为](../design/specs/2026-12-31-windows-installer.md)。

在 Linux x64 的隔离环境中，准备支持 32 位应用的 Wine、wineserver 和 Xvfb，运行 `xvfb-run -a node scripts/verify-windows-installer.mjs`。脚本用临时 Wine 注册表和合成文件编译 NSIS 测试包，不执行真实客户端，不发布。测试固定 RC10 比较样本，验证 RC9 升级、同版不变、降级、缺失文件修复、路径与范围锁定、错误架构和解压失败。更新 electron-builder 时同时核对模板钩子和注册表格式。

Windows 原生验收仍需在隔离账户复核 x64、ARM64、UAC 同意和拒绝、当前用户与所有用户、自定义非系统盘、拔盘后重试、双记录冲突和安装取消。对照升级前后的 Hosts、凭据、快捷方式与旧目录。故障注入只用测试副本，验证错误包不卸旧版、缺文件不报成功。只检查关键文件存在、可读且非空，不保证文件内容完整或失败时自动回滚。

## 冻结和发版

先运行 `git diff --name-only --diff-filter=A <上一正式标签> HEAD -- docs/releases/changes/`（替换尖括号占位符），逐项核对代码、说明、测试、验证结论及风险。将用户可见行为和未验事项整理到本次发布说明，维护类改动保留追溯路径。不得把四项路径检查当作平台或长测通过的证据。

1. 功能变更升次版本，兼容修复升补丁，RC 从 1 递增，正式版移除后缀。一次只推进一个 `release/vX.Y.Z` 的候选，禁止移动旧标签。冻结后只接收阻断修复与证据；变更后重验。
2. 对齐 `package.json`、锁文件顶层与根包的版本。提交 `docs/releases/v<版本>-notes.md`（第一行 `# Rocker v<版本>`，正文含变更、升级、回退和已知限制）及同目录 `v<版本>-admission.json`。以下仅为格式示例，`NOT RUN` 会拒绝发布：

```json
{
  "version": "0.8.2-rc.1",
  "blockers": ["H01", "H02"],
  "windows": { "status": "NOT RUN", "evidence": "" },
  "macos": { "status": "NOT RUN", "evidence": "" },
  "externalHosts": { "status": "NOT RUN", "evidence": "" }
}
```

3. P0 关闭且 `blockers` 为空才准入。实测标记 `PASS` 并填写可追溯证据；明确授权的例外用 `EXCEPTION`，`evidence` 写决定出处，额外字段 `disclosure` 写与发布说明逐字一致的风险描述。脚本检查格式与披露，不能代替人工核实。不得伪造验收或把上次例外自动延续。
4. 在干净且已同步的 release 分支运行 `npm run verify`、`npm run audit:release` 和只读 `npm run release:check`。确认分支尖端、版本、标签未占用、说明与授权。手动演练使用选定引用的同一个 SHA；不从浮动输入再次取源码。
5. 取得本次发布授权后，维护者才可推送精确指向冻结 SHA 的单个版本标签。**标签推送将触发自动发布。** CI 在验证和发布前复查远端分支、标签和源码。等待结束前不要推进冻结分支。核对同一运行、提交、版本下 Windows x64/arm64 EXE 与 macOS x64/arm64 DMG、ZIP 共六件的 SHA-256、大小和发布状态。

## 发布后核对

- 核对发布页版本、预发布标记、说明、六件制品及其摘要；保留运行链接、标签和提交 SHA。RC 成功不更新正式版下载入口。
- 正式版发布后同步中英文首页、文档中心、产品路线和问题台账。已授权例外保留原记录，不把 `NOT RUN` 改为 `PASS`。
- 核对版本标签、发布提交和制品证明，检查发布线的修复是否已同步至 main。main 允许先行开发，不要求其尖端与生产标签相同。

## 异常与回退

- [发布脚本](../../scripts/publish-candidate.mjs)只使用冻结提交的 `docs/releases/<标签>-notes.md`，缺失时停止，不自动生成说明。新建草稿后、续传前、上传后转公开前、公开后及重试发现已发布版本时，逐次核对标题 `Rocker <标签>` 和完整正文。正文仅忽略 CRLF/LF 差异和文末换行；标题、风险披露、链接或其他内容不同均停止，不自动覆盖远端内容。
- 读回和转公开不是原子操作，发布期间不要手动编辑。遇到 `Release title mismatch` 或 `Release notes mismatch`，先核实是否已经公开，对照冻结文件与准入披露，记录运行、版本和差异，交由维护者处理。公开后校验失败并不撤销发布，禁止盲目重跑或移动标签。
- 保留每次运行 ID、尝试次数、首轮失败日志、SSH 摘要、平台证明、例外与发布结果。仅对已确认的环境故障重跑失败任务；不跳过门禁。草稿只能续传匹配的缺件，哈希冲突、标签漂移或已发布缺件须停下调查，不覆盖。
- 用户侧先结束任务、备份数据和凭据，在副本中验证上一可信版本可读后再回退。仓库侧用版本修复 PR 纠正缺陷并同步到 main，通过更高补丁号发布，不改旧资产，不强推。
