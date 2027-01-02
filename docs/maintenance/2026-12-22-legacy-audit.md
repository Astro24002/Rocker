# Rocker 历史问题台账与分支准入

2026-12-22 UTC · 维护基线 `v0.8.1` / `f4fe79f85d47ddb4cf0be3efd935e250cfe585cc`。检查对象为该提交与本机 `fix/v0.8.2-pf-lifecycle` 未提交工作树，以下本地验证不代表已发布。下一次复核保留本记录，新增日期、提交、证据和状态变化。

**当前进度：PR #3 已合入 develop，F03 已集成复验，详见第 19 节。** 以下原始复现和优先级按审计时状态保留。暂不将首启旧报告认定为现版连接故障。手动建卡不要求在线。

**2026-12-22 后续更新（B01 部分完成）：** 已从 `v0.8.1` 创建远端 `develop`，启用 16 条分支的防强推、防删除保护。`main` 已对齐生产源码，版本标签已保护，新 CI 尚未合入。详见第 8 节。下文保留治理前的检查记录与建议，当前执行规则见[发布手册](release-process.md)。

## 1. 基线与证据

- 只读检查远端 refs、GitHub 分支、Release、Issues、PR、最近 35 条 Actions，回看 v0.6–v0.8.1 版本记录、验收单和维护路线。查询时没有返回开放或已关闭的 Issue、没有开放 PR，不能据此推断没有问题。已检查启动、SSH/PTY、PF、SFTP、History、存储、凭据和发布链路的关键路径，非逐行安全审计。
- 默认 `origin/main` 为 `38da01f`（包版本 `0.5.5`）；本机 `main` 为 `1145f7c`（勿覆盖，较远端多 13 个提交）。`git rev-list --left-right --count origin/main...v0.8.1` 返回 `0 55`；本地 main 与该标签为 `0 42`。
- 未发现名为 `production` 的远端分支。`release/v0.8.1` 与 `refs/tags/v0.8.1` 同为 `f4fe79f`。最新正式 Release 返回 6 个资产，`target_commitish` 字段为 `main`，不能把它当作制品的源提交；以解引用后的标签和构建证明为准。本次未重新下载安装包。
- `main` 和 `release/v0.8.1` 的分支 API 均返回 `protected: false`。未变更保护规则、分支、标签、CI 或 Release。历史发布中的重试与例外保留原记录，不能作为未来版本豁免。

## 2. 按优先级处理

P0：阻断候选；P1：合入或发布前处理或明确例外，标明风险；P2：有证据的后续治理，不与现版故障混算。H01、H02 是同一类跨存储一致性问题的两个入口。

| 编号 | 状态 / 影响 | 要做什么，怎样关闭 |
| --- | --- | --- |
| P0 F02 | 2026-12-23 从 P2 升级：允许改名覆盖的服务端上，移动重试可覆盖另一文件。工作树已修复已复现路径，未发布 | 第 13 节。保留回环、新旧目标内容及跨窗口并发回归；核对冻结候选和授权服务端，未验项单列。 |
| P0 H01 | 已复现：手动保存失败仍写入新主机或改动旧目标，界面可能继续显示旧值 | Hosts / 存储。预检凭据可写性，并为跨存储提交提供回滚或可重入恢复；故障后重读配置及凭据，不能以旧凭据连接新目标。覆盖无凭据离线建卡、编辑保留私钥、并发编辑和写入中断。 |
| P0 H02 | 已复现：删除报错时主机已经消失。PF 规则先于主机移除，凭据可能残留；后两者为顺序风险，未验证实际损失 | Hosts / PF。先完成引用、权限和凭据检查。明确不可逆边界、备份和重试，失败不能静默丢规则，不能清除他窗资源。重启后核对主机、规则和两种凭据。 |
| P1 B01 | 分支基线分离，默认分支不代表生产。`.github/workflows/build.yml` 在 PR、main 推送和版本标签等触发，普通 release 分支推送不等于已跑完整门禁 | 仓库管理员。先做保护和分支对齐决策，再以单独 PR 演练，见第 5 节。 |
| P1 D01 | 生产审计范围有缺口；运行时升级只在本机验证；打包工具仍报风险 | 构建。除 `npm audit --omit=dev` 外单独评估 Electron 与渲染包，再检查打包链。验证两个平台的安装包、签名状态、原生模块及旧数据后再考虑发布。 |
| P1 R01 | PF 记录累积有本机修复；CI RSS 波动原因未定 | 连接内核。按[PF 验证记录](../releases/2026-12-22-v0.8.2-pf-lifecycle-verification.md)复测冻结提交，留存首次和重跑日志，分开比较客户端与夹具。维持 25% 上限。 |
| P1 N01 | `NOT RUN`：原生与外部主机，不是已确认的代码缺陷 | QA。按[原生清单](../releases/v0.8.1-native-acceptance-checklist.md)逐平台补 Windows/macOS 安装、升级回退、DPAPI/Keychain、任务栏、多显示器、休眠唤醒、两小时混合负载和授权外部主机。macOS 未做 Developer ID 签名的限制保留。 |
| P2 S01 | 空配置首启 `Connection Error` 是历史报告。本机全新和残留场景均未复现，根因未知 | 启动。保留 Windows 首启必测；出现干净目录自动开连、无法首次登录或阻断使用时立即升 P0。不能用隐藏错误或取消全部重连来关闭。 |
| P2 F01 | 生命周期风险：失败和取消的 SFTP 任务可重试，手动隐藏只改变渲染状态，主进程记录可保留到窗口释放 | SFTP。`SftpWorkspacePage.tsx` 的 `onDismiss` 与 `sftp-manager.ts` 的 `runTransfer`、`releaseOwner`。用大量取消、失败、隐藏、重试、关页和关窗量化驻留；明确丢弃语义后再改，不把失败任务当作成功自动过期。未证明 RSS 泄漏。 |
| P2 I01 | 主机资料返回范围不一致：bootstrap 省略 `identityFile`，`hosts.list()` 返回完整资料 | IPC。核对编辑器、导入和刷新调用方是否确需路径，统一最小返回值；测试保存保留路径、显式换钥与导出脱敏。路径不是私钥内容，本轮未发现据此泄露私钥的证据。 |

## 3. 复现与诊断

### H01 / H02：可重放的故障注入

沿用 `electron/ipc/register.test.ts` 的 `createHarness()`、`registerIpcHandlers`、`invokeFrom(21, …)`；将 `dependencies.hosts` 换成临时目录中的真实 `HostStore`。每次用新 `HostStore` 实例读盘。下表为本机临时探针实测，未把错误结果写成产品的通过标准。与标签对比，`electron/ipc/hosts-handlers.ts` 手动保存、删除的关键写入顺序未变。

| 动作（同一测试 ID，回环地址） | 注入故障 | 调用结果 | 重新读盘 |
| --- | --- | --- | --- |
| 新增，端口 22 | `credentials.set` 拒绝 | 保存失败 | 仍有主机，端口 22 |
| 编辑，改成 2222 | `credentials.set` 拒绝 | 保存失败 | 端口已改为 2222 |
| 删除 | `credentials.clear` 拒绝 | 删除失败 | 主机已不存在 |

`src/app/App.tsx` 等待 IPC 成功才更新列表，因此应同时验证界面和磁盘。测试凭据为合成值，未操作真实钥匙串。复测要加上主机写入失败、部分清理失败、撤销失败和进程中断；不要把密码、私钥或路径写入恢复日志。首次直连走 `openFirstLogin`，必须独立验证认证成功但保存失败、取消和重名竞争。
### S01：如何识别首启问题

1. 核对版本、平台、是否使用过旧用户目录及复现步骤。新建隔离用户目录，不清除用户原数据。区分 `startup-failed`、`renderer-load-failed` 与 SSH 错误。
2. 同一启动中先看 `startup-sessions-discarded`，再按窗口看 `bootstrap-ready` 的状态和数量。`blocked` 时未知数量不填 0。`open-requested` 的 `direct/saved/restore` 仅说明收到请求，实际 SSH 结果看后续 `session` 和 `connection`。日志有容量上限，缺记录不能单独证明从未连接。
3. 只提供脱敏诊断。新增事件仅取类别、数量、状态和窗口编号；不带用户目标、凭据、路径或终端内容。首启与旧数据清理通过不代表 Windows 个案已修复。

## 4. 验证与归档

Linux，Node 24.15.0。以下为当日工作树的结果。

- `npm test -- --maxWorkers=2 --testTimeout=15000`：首轮 1,315 通过，1 失败，1 跳过。`agent-mfa.integration.test.ts` 在建立连接前解析随机生成的测试密钥失败；独立生成解析 500 次失败 1 次。改为 Node 临时 PEM 夹具后 500 次零失败，未改变客户端认证；真实 Ed25519 仍由 OpenSSH 回环覆盖。相关 120 项通过，全量复测 106 文件、1,316 项通过，单独长测 1 项跳过。类型检查和生产构建通过。
- `node scripts/verify-storage-compatibility.mjs`：补入正式标签后 12 个版本（0.7.2、0.8.0、0.8.1 RC4–12、0.8.1）各 8 个存储，JSON 往返、中断及冲突导入通过；RC4 旧工作台文件逐字节保留。
- `node scripts/verify-openssh-local.mjs --agent --electron`：本机 OpenSSH 与无头 Electron 回环通过，包括空首启、残留快照、真实直连、独立 PTY 目录、SFTP 双向目录、PF 服务恢复与多窗退出取消。原生退出确认使用测试替身。
- `npm run test:soak -- --duration-ms=10000`：6 次重连、零失败、资源回基线，无 RSS 结论。先前 PF 阶段的 30 分钟结果不能替代当前工作树的正式长测。

- D01：使用 `npm audit --registry=https://registry.npmjs.org`（默认镜像审计 404）。生产 `--omit=dev` 前后均为 0，全量从 24（严重 2、高 15、中 7）降至 10（严重 0、高 5、中 5）。Electron 43.4.0 → 43.10.1，Vite 7.3.8、Vitest 4.1.12、sharp 0.35.6；余项涉及 plist、tar、semver、minimatch 及打包依赖链，计数含间接影响。未强制降级打包器。生产审计及 `scripts/audit-production.mjs` 均不会完整检查 dev 标记下的随包代码。

**历史关闭项：** PF 目标拒绝连接后同监听恢复、独立 PTY 目录、旧窗口记录冷启动清理已有对应回环证据；保留回归，不重复立项。独立 Codex Workspace、Snippets 和旧版顶部会话标签已退出范围；旧文档不作为开发指令。跳板机无新增计划，便笺仅 v0.10 复议。

## 5. 分支与发布准入建议（未执行远端操作）

1. 保护 `main`、`release/*` 和版本标签；限制强推、删除和直接写入，要求 PR 复核与测试。对齐 main 独立审批，不将 55 个提交混入修复。已发布标签不移动。
2. 从验证过的生产标签分开提交存储修复、诊断、依赖与测试。每批运行 `npm ci`、类型检查、全量测试、构建、双范围审计与相关回环。合并前复查差异、锁文件和回退副本。
3. 正式候选必须同源码完整长测、资产证明及原生结论；例外须单独授权。发布与回退均需明确确认。

## 6. 2026-12-22 治理后复核

- B01：规则集 `30198306` 已生效，远端 `develop` 与生产标签一致。保护范围限分支删除和强推，不限制普通快进推送，不强制他人审批。`main`、版本标签及 Release 均未改动。
- 本机 Linux，Node 24.15.0，`f4fe79f` 加工作树变更。`npm run verify` 首轮 1,326 通过、2 失败、1 跳过；SFTP 双向目录传输和保留双份测试超出默认 5 秒。两项各有两个独立 3 秒等待及连接开销，仅将这两项整体限时改为 10 秒。复测 1,328 通过、1 项独立长测跳过；类型、构建、12 版存储兼容均通过。
- `actionlint` 1.7.7 通过；`npm ci --dry-run --ignore-scripts` 通过。生产审计 0 项，`npm run audit:release` 仍为 D01 的 10 项。`npm run release:check` 按预期拒绝在当前修复分支发布。未执行新远端工作流、双平台打包、原生验收、外部主机或发布长测。

## 7. 2026-12-22 H01/H02 复核（工作树，未发布）

基线 `f4fe79f`，Linux、Node 24.15.0。原始复现与优先级保留在第 2–3 节。当前状态：本机修复，待平台验收；[机制和回退边界](../architecture.md)、[待发布记录](../releases/changes/host-storage-consistency.json)。

- 修复前：`npm test -- electron/application/startup.integration.test.ts -t 'host writes across stores'` 两项失败。凭据不可用时新主机已落盘；第二种凭据清理失败时主机已消失。
- 修复后：主进程启动、恢复日志、IPC、PF 管理器及工作区服务 5 个测试文件共 174 项通过。覆盖离线保存、编辑失败、真实 PTY 成功后保存失败、主机文件写入后异常、并发读取、Vault 锁定及内存回滚、清除凭据或删除主机失败、规则恢复、重试、窗口归属和渲染代际。初次类型检查暴露旧签名与测试类型问题，更正后通过。
- 中断用例使用挂起操作和全新恢复对象，核对主文件及备份字节、缺失文件、重复恢复、损坏快照阻断及修复后重试。非物理断电测试。系统凭据使用替身；Windows/macOS 实机与外部主机未验。
- 追加子进程中断：首轮 Node 默认类型剥离不支持 TypeScript 参数属性，未执行到存储逻辑。启用 `--experimental-transform-types` 后日志测试 3 项通过。子进程写入主机、转发与凭据夹具后以指定状态码退出，父进程验证三处均为未提交内容，再用新的日志实例恢复并逐项比较。
- `node scripts/verify-openssh-local.mjs --agent --electron` 通过，包含真实 OpenSSH 本机回环、无头 Electron、首次直连、Vault 重新解锁、双 PTY、SFTP 双向目录、PF 服务恢复及窗口隔离。原生退出确认框仍为替身。
- `npm run verify` 通过：四项同步检查覆盖工作树 41 个实现文件、7 份变更记录；TypeScript 通过，109 个测试文件 1,352 项通过、1 项独立长测跳过，生产构建及 12 版历史存储往返通过。本轮未执行正式发布长测。

### 原生复核清单

仅用独立测试账户、合成凭据和隔离数据副本。记录被测 SHA、系统版本、凭据模式、文件权限、退出阶段与恢复结论，不上传 `.host-change/`、备份、用户路径或原始日志。

1. Windows 与 macOS 各测系统凭据和 Vault。验证离线新增、不换钥的编辑、修改目标并保存新凭据；拒绝凭据访问后确认目标和原凭据未错配。
2. 两个窗口分别打开同主机转发；从非所有者窗口删除应被拒绝。对测试副本注入规则写入失败，核对主机、规则和凭据完整，原监听仍能使用。解除故障并从所有者窗口重试。
3. 在隔离副本的 `pending.json` 已写入、尚未提交时中断，使用同一版本重新启动，核对恢复后主文件和 `.bak`，再次启动不重复回滚。权限受阻时禁止绕过保护或直接降级。

## 8. 2026-12-22 GitHub 治理复核（B01，生产源码已对齐）

- 仓库简介已更正为桌面 SSH 客户端并补充 8 个主题。保留 `main` 为默认分支，未删除分支、标签、运行记录或发布资产。
- GitHub API 回读：分支规则 `30198306` 与标签规则 `30224886` 均为 active，与[发布手册](release-process.md)中的两份快照一致。55 个现存标签均匹配 `refs/tags/v*`。仅禁止更新与删除，不禁止创建；未操作真实标签。`npm test -- tests/release-policy.test.ts tests/documentation.test.ts` 通过 13 项，快照测试不代替远端复核。
- `build.yml` 保持 active；`retry-rc6.yml`、`publish-rc7.yml` 均为 disabled_manually，历史运行 [RC6](https://github.com/Astro24002/Rocker/actions/runs/50300192069) 和 [RC7](https://github.com/Astro24002/Rocker/actions/runs/50624146953) 仍可读。默认工作流令牌只读，不允许 Actions 审批 PR；具体作业还要核对 YAML 的权限声明。
- [PR #1](https://github.com/Astro24002/Rocker/pull/1) 从 `release/v0.8.1` 到 `main`，未启用自动合并。GitHub 记录 `Astro24002` 于 14:27:11 UTC 合并。预合并提交 `5687e75` 和实际合并提交 `dd060af` 的父提交均为 `38da01f` 和 `f4fe79f`，树 `cf85cf6f1a99511c83108a5174c84ea3d4b7f552` 与正式标签一致。合并后获取 `origin/main`，祖先检查和零文件差异复核通过。
- 合并时 [PR 工作流](https://github.com/Astro24002/Rocker/actions/runs/51081266626) 的 verify 已通过，打包未完成。另查 [main 工作流](https://github.com/Astro24002/Rocker/actions/runs/51082149524)，两者不代表本地 v0.8.2 工作树或实机验收通过。

## 9. 2026-12-23 维护复核（v0.8.1 `f4fe79f` 加 v0.8.2 工作树，Linux）

- B01：第 8 节两次运行最终均为 `failure`。verify 和 Windows 打包均成功，macOS 作业 `157727838890`、`157731119563` 均取消，步骤列表为空。GitHub 检查注解指出托管 macOS arm64 容量不足，未分配运行器；没有 macOS 构建或安装结论。未重跑、未发布。这是旧流程验证，不是本地新 CI 的验证结果。
- D01：官方 registry 的 `npm audit --omit=dev --audit-level=moderate` 报 0 项；`npm run audit:release` 仍报 5 高、5 中、0 严重，集中于打包依赖链。没有调整审计范围或准入标准，仍待复核。
- R01：`npm run test:soak -- --duration-ms=60000` 运行 36 轮，重连 36 次，零失败，最终资源回基线，PF 运行实例、监听和启动任务均为 0，临时结果 36 条。`finalRssGrowthRatio` 为 `null`，短测不作内存增长结论；未执行本轮冻结源码的 CI 长测。
- I01：首次 `npm test -- electron/ipc/register.test.ts src/app/bridge.test.ts` 99 项通过，6 项失败。列表、收藏和 OpenSSH 导入可返回私钥路径；复制没有继承密钥，但缺少统一状态字段。修复后两文件 105 项通过，再加 HostEditor、host-store、config-bundle、诊断 sanitize 用例，6 文件共 170 项通过。真实临时存储验证保留路径、显式换钥、旧编辑不覆盖新密钥、清除后拒绝过期请求。主动导出的模板按原约定保留路径，与诊断导出不同。
- I01 本机回环：构建后运行 `node scripts/verify-openssh-local.mjs --agent --electron`，`ROCKER_HOST_VIEW=PASS`。无头 Electron 通过真实 IPC 读取列表、切换收藏、保存不含路径的资料，再用原加密私钥通过 OpenSSH 认证。独立 PTY、SFTP 双向目录、PF 服务恢复、多窗口及冷启动也通过。未验证 Windows/macOS 原生安装、系统凭据和授权外部主机。回退此变更不需要迁移数据；旧版读取接口会重新返回本地路径。

## 10. 2026-12-23 D01 打包链复核（Linux 工作树，未发布）

- 初始全量审计为 10 项。`npm test -- tests/packaging.test.ts` 新增用例首轮 32 通过、2 失败：锁文件混用镜像、存在 `semver` 6.3.1 和 7.7.4。隔离目录使用官方源执行 `npm ci --ignore-scripts` 报 `EALLOWREMOTE`，拒绝来自另一域的 `yocto-queue`。
- Babel 所用副本更新到 6.3.2，`app-builder-lib@26.15.3` 原范围 `~7.7.3` 不能取得修复，按[发布手册](release-process.md)定向覆盖到 7.8.6。锁文件 579 个包路径不变，除这两份外仅将其余 504 个镜像 URL 改为官方地址，完整性哈希不变。没有改运行时依赖和打包器版本。回退时将 `package.json` 与锁文件一起恢复到本次变更前，再做干净安装；旧风险会恢复。
- Node 24.15.0 / npm 12.2.3 新目录 `npm ci --registry=https://registry.npmjs.org --no-audit --no-fund` 安装 460 个包，`AppInfo` 解析 RC 和正式版渠道、`ssh2` 加载通过。npm 阻止 5 个安装脚本（cpu-features、ssh2、electron-winstaller、两份 esbuild），没有放宽策略，不能推断原生模块或安装包通过。工作树仅更新两份 semver。打包与发布策略 45 项通过；首次类型检查发现测试锁文件类型遗漏字段，修正后通过。
- 生产审计 0 项；`npm run audit:release` 为 9 项（5 高、4 中、0 严重），未改变门槛。`npm audit --include=dev --json` 的 `via` 中有直接公告的包为 `plist` 3.1.0、`tar` 7.5.24 和 `minimatch` 9.0.9 / 10.2.6，另 6 项为打包依赖连带告警，并非仅 9 条公告。当前修复范围分别要求至少 5.0.1、8.0.2 和 11.0.8，超出调用方主版本；核对 `app-builder-lib@26.18.1` 仍受相同限制。不强制跨主版本替换，不采用审计建议的打包器降级。D01 保持开放，待上游兼容升级和 Windows/macOS 原生复核。
- `npm run check:sync` 覆盖工作树 42 个实现文件、10 份记录；`npm run verify` 通过（1,366 通过、独立长测 1 项跳过，生产构建和 12 版历史存储通过）。干净安装目录独立构建的 `out/` 与工作树逐文件比较一致。工作树 `node scripts/verify-openssh-local.mjs --agent --electron` 通过，覆盖真实本机 SSH/PTY、SFTP 双向目录、PF 服务恢复和 Electron 冷启动。未执行外部主机验证和冻结源码 30 分钟长测。

## 11. 2026-12-23 R01 测量隔离（Linux，Node 24.15.0，`f4fe79f` 加工作树，未发布）

- 原长测客户端和 SSH 服务共用一个进程，只有合并 RSS。首轮新增测试 11 通过、2 失败（无隔离参数和独立读数）；直接用 Node 加载测试服务时 `ssh2` 的 `Server` 具名导入失败，改用默认导入。末段边界另测 12 通过、1 失败：仅有 `1,800,001 ms` 样本仍得到中位数。修正后 `npm test -- tests/soak-runner.test.ts electron/ssh/soak-diagnostics.test.ts electron/ssh/test-fixtures/ssh-server.test.ts` 21 项通过，类型检查通过。
- 新增[独立诊断模式](release-process.md)，测试服务使用子进程，按轮采集两端 RSS，并检查退出。默认和发布仍同进程；逐轮清理增加待处理请求及完整服务端资源检查。正式版 30 分钟与 25% 上限不变。无应用端、用户存储或公共 IPC 变更。回退诊断工具时应保留末段时间上界和对应回归用例。
- `npm run test:soak -- --duration-ms=60000` 改动前 36 次重连，隔离初测 34 次。修正边界后并行复测：默认模式即使外部设 `ROCKER_SOAK_ISOLATE_FIXTURE=1` 仍返回 `shared`，36 次重连；显式 `--isolate-fixture` 返回 `ROCKER_SOAK_DIAGNOSTIC`，34 次重连。均零失败、资源回基线。最后一轮分钟日志的同进程 RSS 84,475,904 字节；隔离客户端测试进程 83,099,648 字节、服务端 94,068,736 字节。仅验证读数分开，不比较性能，不推算增长或归因。两者 `finalRssGrowthRatio` 均为 `null`。
- `npm run verify` 通过：同步检查覆盖 46 个实现文件、11 份变更记录；类型检查通过，1,370 项测试通过、1 项独立长测跳过，生产构建及 12 版历史存储通过。`node scripts/verify-openssh-local.mjs --agent --electron` 本机回环通过，覆盖双 PTY、SFTP 双向目录、PF 服务恢复、首次登录和冷启动。
- R01 保持开放。冻结提交的同负载 CI、30 分钟对照、Windows/macOS 和外部主机本轮未验。不将历史波动认定为已解决。

## 12. 2026-12-23 F01 SFTP 任务清除（Linux，`f4fe79f` 加工作树，未发布）

- 原行为：× 只隐藏提示，重新读取列表仍能拿到记录。用临时文件和模拟连接获取在实际任务管理器中生成 500 次取消（3 个占用并发位）和 500 次失败，各重试一条。关闭工作区后有 1,000 条记录，租约和通道均为 0，但仍引用 1,000 个控制器和 1,000 个执行 Promise。此检查统计对象引用，不是网络吞吐或 RSS 泄漏结论。
- 决策：成功仍按一分钟过期；失败和取消不自动丢弃。底栏或列表点 × 才清除该条记录和重试信息，不删除文件，不影响其他任务。正常清理后，重测上述四类运行对象均为 0；清除 999 条后剩余 1 条仍可重试，释放窗口后记录为 0。清理异常不报告成功。无需存储迁移，回退需同步主进程、preload 和渲染层，旧版会恢复仅隐藏行为。
- 初测缺少管理器方法、IPC 处理器和界面操作。并发测试第一次复测时，测试替身把重试通道误作仅用于清理的通道，缺少 `end`；改为显式模拟第二次连接失败，验证旧 × 不会删除新尝试。`npm test -- electron/sftp/sftp-manager.test.ts electron/ipc/register.test.ts electron/sftp/sftp-manager.integration.test.ts` 140 项通过，含窗口/代次隔离、重试冲突与本机 SSH 夹具的目标文件保护。`npm test -- src/features/workspace/WorkspaceLandingViews.test.tsx` 24 项通过，含清除失败保留任务、迟到快照和列表单项操作。
- `npm run check:sync` 覆盖 50 个实现文件、12 份变更记录。Node 24.15.0 下 `npm run verify` 通过：类型检查、1,374 项测试通过、1 项独立长测跳过、生产构建和 12 版历史存储通过。`git diff --check` 通过。
- `node scripts/verify-openssh-local.mjs --agent --electron` 通过。`ROCKER_SFTP_DISMISS=PASS`：真实本机 OpenSSH 向不存在的目录上传失败，Electron 按 Enter 重试，确认第 2 次失败后在 900 × 640 窗口通过键盘清除，底栏消失、IPC 列表为空、源文件内容不变。双 PTY、双向目录、PF 服务恢复和冷启动也通过。原生退出对话框仍使用替身。
- 浏览器样例另验 900 × 640 下中英文取消、× 的焦点、提示与 Enter 清除，按钮均为 28 × 28。中文首张截图缺字，预览临时指定本机 Noto Sans CJK SC 后复核，不改变产品字体。未验证 Windows/macOS 原生环境、授权外部主机及冻结源码的 30 分钟长测，不据此关闭 F02 或 R01。

## 13. 2026-12-23 F02 远端目标保护（Linux，`f4fe79f` 加工作树，未发布）

- **P0 复现**：在允许普通改名替换文件的本机 SSH 夹具中，目标目录缺失使移动失败。创建目录并把另一文件放到目标位置后重试，下载读回的是源内容，原目标丢失。另测跨窗口上传写入暂存文件时，另一窗口可以改名占用同一目标。两项首次测试均失败，均使用隔离测试数据。旧版遇到失败先核对目标，避免直接重试。
- 修复：入队时预检不能代替实际移动时复查。每次执行都用 `lstat` 检查，非空即拒绝。管理器对同一主机和目标路径的上传、移动、改名互斥。复测两份文件均逐一下载核对，移开冲突项后第三次尝试成功；第二窗口同名改名失败、不同目标成功，取消一项不影响另一上传及共享 PTY。
- 单文件提交故障注入首测 13 通过、2 失败：忽略 chmod 仍提交、通道中断后未尝试备用清理。补权限回读和原连接限时清理后 `npm test -- electron/sftp` 68 项通过。另补清理被拒、重命名回执丢失，`npm test -- electron/sftp/file-commit.test.ts` 17 项通过，含不支持扩展且普通改名拒绝覆盖、拒绝权限和取消。只有明确不支持扩展才沿用普通改名，不先删除目标。
- `node scripts/verify-openssh-local.mjs` 返回 `ROCKER_SFTP_CONFLICT=PASS`：确认期间权限变动被拦截，原件摘要及变更后权限保留，失效链接阻止移动和改名，重新确认后正常替换仍保留普通权限位。
- 范围：外部写入可发生在最后检查和提交之间；同元数据变化、主机别名、ACL、链路中断后的服务端结果均不能据此保证。回执丢失时先检查目标，不自动撤销；清理拒绝、超时或整条连接中断可能留下临时文件。未验授权外部服务器、Windows/macOS 和冻结源码长测。无存储迁移、无 IPC 变化；回退需同步管理器和提交模块，会恢复覆盖风险，不能恢复已丢失的数据。
- Node 24.15.0：`npm run check:sync` 覆盖 52 个实现文件、13 份记录。`npm run verify` 通过：1,385 项通过、1 项独立长测跳过，类型、构建和 12 版历史存储通过。`git diff --check` 通过。构建后 `node scripts/verify-openssh-local.mjs --agent --electron` 通过；本机 OpenSSH 验证权限冲突、失效链接及双向传输，另以无头 Electron 复核失败任务重试清除、双 PTY、PF 与冷启动。退出确认框为替身。

## 14. 2026-12-23 R01 长测证据核验（Linux，Node 24.15.0，`f4fe79f` 加工作树，未发布）

- 原流程的 `grep` 只认行首；空汇总、截断 JSON、混入诊断和错用 RC 时长四种样本的文本检查均返回 0。Vitest 断言和管道退出检查独立存在，未发现因此发生错误发布。
- 首测缺少核验模块、工作流未调用；补充日志留存测试时原流程未保存标准错误。按[发布手册](release-process.md)改为分别检查退出状态与日志内容，按 SHA、运行编号和尝试次数留存日志与摘要。未改 SSH 实现、采样逻辑、时限、阈值或存储。回退时同步还原工作流、核验脚本和测试；回退后需人工检查日志完整性。
- `npm test -- tests/soak-evidence.test.ts tests/soak-runner.test.ts tests/packaging.test.ts` 62 项通过。首次同进程运行仅有 7 个分钟样本、250 次重连，进程退出 143，无汇总；按中断处理，不归因为 RSS 超限，不与重跑拼接。
- [本机对照及原始结构化记录](../releases/2026-12-23-v0.8.2-soak-comparison.md)：同进程重跑 30 分钟 1,071 轮，RSS +1.79%；隔离诊断 30 分钟 1,018 轮，客户端 +6.43%、测试服务 +1.59%。均零失败、资源回基线。RC 模拟 3 分钟 107 轮，仅按 RC 条件通过。R01 保持开放，本机负载低于历史 CI，冻结提交、同负载 CI 和平台长测未验。

## 15. 2026-12-23 Electron 回环异步等待（Linux，工作树，未发布）

- 首次 `node scripts/verify-openssh-local.mjs --agent --electron` 在 SFTP 清除后断言失败：IPC 仍返回第 2 次尝试、状态 `running`。在空配置的无头 Electron 上以真实 `hosts.list()` 验证，要求第 3 次读取才满足条件；本机 `playwright-core` 1.63.0 的 `waitForFunction(async …)` 只调用一次，返回 `false`，未继续轮询。不能把这个失败认定为客户端删除了正在传输的任务。
- 六处异步检查改为在 Node 中逐次等待 IPC 返回明确的 `true`，异常直接失败，总时限 10 秒。清除时定位实际工作区底栏，确认移除后再核对 IPC 空列表和源文件。相同空配置实测调用 3 次。`npm test -- tests/electron-verification.test.ts` 首次缺少辅助函数，修正后 4 项通过，含挂起、持续不满足、IPC 拒绝和任务状态变化。
- 回环复测通过 `ROCKER_SFTP_DISMISS`、`ROCKER_FIRST_LOGIN`、`ROCKER_ELECTRON_LOCAL` 等检查，包含 SSH 与 PF 历史、跨窗口退出取消和冷启动。未改产品功能或存储；回退验收工具会重新产生提前继续的风险。退出对话框仍是替身，原生平台及外部主机未验。
- 第 14–15 节联合验证：`npm run check:sync` 覆盖 53 个实现文件、15 份记录。`npm run verify` 类型检查、1,404 项测试、生产构建和 12 版存储通过，1 项独立长测默认跳过，单跑结果见第 14 节。重新构建后再跑一次回环亦通过。`git diff --check` 通过。

## 16. 2026-12-23 D01 审计覆盖和候选准入（Linux，`f4fe79f` 加工作树，未发布）

- 复现：`npm ls scheduler` 与 `out/renderer/assets` 确认 React DOM 携带 `scheduler@0.27.0`，标为开发依赖。模拟该包高危时旧脚本不拦截，分级统计不一致亦可通过。OSV 等量响应中含空值、错误或错误类型也可能返回空告警。均为故障注入，不代表这些包出现真实新漏洞。
- 修复：按[发布手册](release-process.md#打包依赖复核)解析渲染依赖，按锁文件路径去重并处理嵌套、提升、循环、peer 与可选依赖，校验 npm 各级计数。生产回退拒绝空清单、缺版本、异常记录和不完整结果。未更改依赖、产品、存储、审批要求或风险阈值。回退两份审计脚本及测试会恢复漏判；OSV 改变响应格式时先核实再适配。
- 定向首测 15 通过、4 失败；修正后类型检查发现空清单样本类型不兼容，改用 `Lockfile` 后通过。`npm test -- tests/production-audit.test.ts tests/release-policy.test.ts tests/packaging.test.ts tests/release-assets.test.ts` 59 项通过。生产 npm 审计 0 项，独立执行 OSV 回退核对 8 个包通过。
- `npm run audit:release` 未触发现有自动阻断条件，仍有 9 个打包相关包（5 高、4 中）。全量报告 `via` 中按公告 URL 去重为 25 条：`tar` 22 条涉及解包、路径和资源消耗，`plist` 1 条涉及解析，`minimatch` 2 条涉及匹配；其余 6 个包为连带告警。`npm view` 复核 `app-builder-lib` 26.18.0 / 26.18.1 仍使用 `tar@^7.5.7`、`plist@3.1.0`、`minimatch@^10.2.5`，不能直接取得第 10 节所列全部修复。未强行覆盖主版本或降级打包器。D01 仍开放，冻结时重审，不等于批准例外。
- `npm run release:check` 在分支检查处返回 1：当前 `fix/v0.8.2-pf-lifecycle` 有未提交变更，包版本仍是 `0.8.1`。本地未见 v0.8.2 候选说明及准入文件；未进入远端分支或标签核验。尚需冻结候选、同负载 CI、Windows/macOS 原生和授权外部主机验证。未发布。
- `npm run check:sync` 覆盖 54 个实现文件、16 份记录。`npm run verify` 通过：类型、1,408 项测试、生产构建、12 版存储；独立长测跳过 1 项。`git diff --check` 通过。第 14 节的 10 个文件摘要仍匹配；本次仅改审计工具和配套材料，未重跑长测或实机测试。

## 17. 2026-12-23 集成复查与 P0 F03（Linux，Node 24.15.0，未发布）

- `develop` 基线 `3f18f588c7b44c1196138d22a4a3579fc6611ef3`，与 PR #2 尖端文件树相同。[集成 CI](https://github.com/Astro24002/Rocker/actions/runs/51322828984) 仅执行基础检查。`npm run check:sync -- v0.8.1` 核对 55 个实现路径、17 份记录。修改前 `npm test -- electron/storage/host-mutation-journal.test.ts electron/application/startup.integration.test.ts electron/ipc/register.test.ts electron/ports/port-service.test.ts electron/sftp tests/release-assets.test.ts` 10 文件、215 项通过，含 H01/H02、F02、B02。发布脚本使用命令替身。
- F03：同一目录创建 `report`（4 字节）和 `report `（6 字节），选后者的列表路径删除。修复前剩下的是 6 字节文件，误删了前者。主进程 `trim()` 改写了有效路径；本地目录浏览、改名确认及远端路径测试也失败。真实 OpenSSH 回环增加两项同目录复制后，首次传输失败，退出 1。另测 IPC 空下载名原本会把目录本身当作目标。
- [精确名称修复](../releases/changes/sftp-exact-names.json)：本机 4 项原始场景复测通过；IPC、Windows 名称参数及工作区回归 126 项通过。`node scripts/verify-openssh-local.mjs --agent` 复测通过 `ROCKER_SFTP_EXACT_NAMES`、原有冲突、双 PTY、PF 服务恢复、窗口隔离及资源回收。无存储变更。此修复未合入；退回旧版时避免对仅尾部空格不同的名称执行操作。原生 Windows 和 macOS、授权外部主机未验。
- D01：官方源 `npm audit --omit=dev --audit-level=moderate` 为 0；`npm run audit:release` 仍有 5 高、4 中，未改依赖和门槛。S01 仍缺 Windows 空配置首启证据。
- R01：`npm run test:soak -- --duration-ms=180000` 同进程短测 108 轮、108 次重连、零失败、资源回基线。临时转发结果 36 → 64 → 64，`finalRssGrowthRatio=null`。不代替同负载 30 分钟长测。
- F03 工作树 `npm run check:sync` 检查 6 个实现路径和 1 份新记录，相对 v0.8.1 共 56 个路径和 18 份记录。`npm run verify` 类型、1,422 项测试、生产构建和 12 版历史存储通过，独立长测跳过 1 项。`git diff --check` 通过。
- 构建后 `node scripts/verify-openssh-local.mjs --agent --electron --mixed-smoke` 退出 0。SSH、SFTP、PF 混合短测 6 轮（65.76 秒），精确名称、双 PTY 目录、PF 服务恢复、首次直连、跨窗口取消退出和冷启动通过。Linux 无头 Electron 在空配置和残留会话两种启动下均无连接请求或终端报错层；退出原生对话框使用替身。不能据此关闭 Windows 首启问题或代替两小时负载验收。

### R01：复核旧 CI 基准差异（被测提交 `f4fe79f`，不是本轮代码）

只读获取运行 `50961887831` 两次尝试的 SSH 日志压缩包，逐件核对 GitHub 返回的 SHA-256 和作业起止时间。两份日志各有连续 30 条分钟记录，重连数等于轮数，操作零失败。下表窗口轮数取相邻分钟记录累计数之差，仅用于比较负载，并非精确的 RSS 样本数。

| 尝试 / 制品 ID | 总轮数 | 5–10 / 25–30 分钟轮数 | 基准 → 末段 RSS 中位数（MiB） | 增长 | 作业 |
| --- | ---: | ---: | ---: | ---: | --- |
| [首次](https://github.com/Astro24002/Rocker/actions/runs/50961887831/attempts/1) / `17508382255` | 6,159 | 1,034 / 1,011 | 163.50 → 237.60 | 45.32% | 失败 |
| [重跑](https://github.com/Astro24002/Rocker/actions/runs/50961887831/attempts/2) / `17510207622` | 6,151 | 1,032 / 1,013 | 209.13 → 232.61 | 11.23% | 通过 |

重跑的基准高 45.63 MiB，末段仅低 4.98 MiB。按原始字节计算，基准差占两次**绝对增量之差**约 90%。负载相近，增长比例不同主要反映起点差异；旧分钟记录没有堆、外部内存或持有对象数据，不能据此认定泄漏、排除泄漏或放宽 1.25 门槛。下一次同负载运行重点对照前 10 分钟及末 5 分钟的内存组成、临时 PF 记录、PTY 计数与清理结果。保留首轮结果，不以重跑覆盖。

## 18. 2026-12-23 R01 同轮内存诊断（Linux，`696a896` 加工作树，未发布）

- 原有分钟记录在清理后采集，与判定 RSS 的每轮清理前读数不同。现在复用每轮 `process.memoryUsage()`，仅保留初始、基准及末段所需快照，结束后逐字段计算中位数。原 `rssMedians` 直接来自同一批分段样本。隔离服务端另算，不更改客户端生命周期或 1.25 门槛。详见[复核方法](release-process.md#ssh-内存复核)。
- 首次新增采样测试时缺少采集器，4 项失败；模拟汇总缺失基准段，旧核验器漏检，1 项失败。修正后 `npm test -- tests/soak-evidence.test.ts tests/soak-runner.test.ts tests/packaging.test.ts electron/ssh/soak-diagnostics.test.ts` 共 68 项通过。隔离测试中使用合成时钟和 3 轮真实恢复验证窗口边界及两端分离，不算长测。旧版 1,071 轮日志仍可读取，测试源码已变更，不复用旧版验收结论。
- `npm run test:soak -- --duration-ms=180000` 同进程 107 轮重连，零失败，最终资源回基线。最后一轮结束于 180,077 ms，106 个清理前样本落在时限内。初始段中位数（字节）：RSS 87,111,680、堆总量 23,388,160、堆使用 19,248,928、外部内存 20,067,810、ArrayBuffer 503,931。基准段、末段和增长率均为空。并行运行过定向测试；未跑新版 30 分钟同负载 CI，R01 仍开放。
- 联合复验：`npm run verify` 类型检查、1,426 项测试、生产构建、12 版存储通过，独立长测默认跳过 1 项。相对 `develop` 的 `npm run check:sync` 覆盖 8 个实现路径、2 份记录；相对 v0.8.1 为 56 个路径、19 份记录。此次仅改测试工具和文档，未改运行时代码或重做原生验收。

## 19. 2026-12-25 · develop 集成复核（4810e6c，未发布）

[集成证据、双平台清单及依赖明细](../releases/2026-12-25-v0.8.2-integration.md)区分 12-23 分支演练与 12-25 合并后验证。[集成 CI](https://github.com/Astro24002/Rocker/actions/runs/51717670360)通过。下一步是准备发布分支，不是推送标签。

- H01/H02、F02/F03、B02：开发分支回归通过，包含真实 OpenSSH 精确名称验证。发布接口仍为模拟；原生凭据与授权外部服务未验。候选变更后重查，不能用开发证据替代。
- R01：30 分钟演练 6,359 次重连、零失败，RSS +0.75%，资源回基线。初次 macOS 无运行器，单独重试后成功；未重跑长测。保留此前波动，正式版门槛不变。
- D01：生产依赖 0 项；全量审计 1 高、6 中，来自打包链。锁文件未变化，不作已修复处理。
- N01、S01：无原生及外部主机验收结论，Windows 空配置首启保留必测；未授权例外。

## 20. 2027-01-02 · v0.9.0 RC11 后复核

- P0 · F04：跨主机复制写入中断后清理回调悬挂，无法结束任务或重试。双服务端回归通过；远端断线可能残留 `.part`，未承诺自动清理或断点续传。
- P1 · T01：点击已连接会话仍需再点终端。另复现减少动效时聚焦隐藏的输入区、右键菜单无法接收 Esc。修复保留键盘侧栏导航和会话独立性。
- R01、D01、N01、S01：保留长测、打包依赖、平台和外部主机缺口。详见[复核记录](../releases/2027-01-02-v0.9.0-closeout.md)。两项修复均不在已发 RC11 中，不沿用旧例外。

## 21. 2027-01-02 · v0.9.0 正式版

- F04、T01 随正式版交付。R01 本版 30 分钟长测通过（6,355 次重连、零失败、RSS +0.89%）。[发布、制品与日志复核](../releases/v0.9.0-verification.md)。
- D01 打包链 1 高 6 中仍待处理。N01、S01 及 Windows 空配置首启等平台项目为本版[公开例外](../releases/v0.9.0-notes.md)，保留待验状态；新版本重新评估。
