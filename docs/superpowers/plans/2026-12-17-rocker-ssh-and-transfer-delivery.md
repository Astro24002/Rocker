# Rocker 连接与传输实施表

对应[设计](../specs/2026-12-17-rocker-ssh-and-transfer-reliability.md)。每批单独评审。v0.8.1 候选只选择已回归的稳定性修复。连接导入与 SFTP 的开发验证各自独立，不随候选默认发布。

| 批次 | 代码与操作 | 验收条件 |
| --- | --- | --- |
| R1 | 在 connection-manager 测试中停住重试握手，关闭自动重连。调整 connection-retry 的取消和用途选择 | 迟到回调不再触发 ready，重试资源归零，首次连接和兄弟租约不受影响 |
| C1 | 提取 config-import，替换 HostStore 的逐块解析，接入 hosts-handlers 原生确认 | 别名、否定、默认值、引号及重复字段与受控 ssh -G 一致。非法端口、未知路由、取消及过期预览零写入，重复提交不重复建卡 |
| F1 | 在 SftpManager 的 transferFile 接入临时文件、长度检查和发布，重试撤销覆盖许可 | 上传下载和目录共用保护。模拟截断、取消、重试时目标已出现。核对原件、任务状态、租约和兄弟 PTY |
| R2 | 在冻结候选上跑 30 分钟 SSH 和 2 小时混合负载，补 Windows、macOS 及外部主机记录 | 对照原生清单逐条留证，未执行项保留 |
| C2 | 完成 T09-00/01 的版本契约、受控 Include、冲突预览和旧格式拒绝测试 | 不会把新路由降级为直连，配置修改导致预览失效 |
| C3 | 按 T09-02 至 T09-05 接入认证、跳板、Host 编辑与跨功能验收 | 同一计划覆盖四个入口，逐跳确认、取消与故障恢复通过 |
| F2 | 在 transfer record 内保存逐文件结果，扩展现有重试交互 | 第 N 项失败只重试未完成项，目标修改后不覆盖，关闭页面仍可完成 |
| F3 | 增加可取消摘要校验和有界批量队列 | 同长度破坏可检测，取消无悬挂通道，错误逐项可见 |

## 验证与回退

1. 执行 `npx vitest run electron/ssh/connection-manager.test.ts electron/storage/host-store.test.ts electron/ipc/register.test.ts electron/sftp` 及新增解析、提交测试。离线差分只使用固定输入。
2. 执行 `npx tsc --noEmit`、`npm test -- --run`、`npm run build`。记录环境、跳过项和回环测试结果。发布和版本号另行决定。
3. 首批保持已有 JSON 和 IPC 结构。回退前等待任务结束并核对未确认文件。保留已有 Host 和 Trust。若导入出现路由偏差，暂停该入口，禁止使用会忽略跳板的旧逻辑自动重导。

## 2026-12-17 工作树验证

基线 `2b0e8e21b9bdb51072800f310bfcedce127ab01e`，Linux、Node 24.15.0、OpenSSH 9.6p1。结果针对带既有改动的开发工作树，不代表 RC5 产物或冻结候选。

| 批次 | 本轮结果 | 证据及保留项 |
| --- | --- | --- |
| R1 | 已实施 | 新增两项回归在修复前分别观察到握手未终止、剩余 PF 仍按 terminal 恢复。修复后连接管理器 118 项通过。 |
| C1 | 已实施 | 固定文本与本机 ssh -G 离线比对通过。IPC 覆盖确认、取消、阻断、文件变化、并发改 Host、窗口换代和再次导入。原生弹窗在 IPC 测试中模拟，尚未实机核对长文本布局。 |
| F1 | 已实施 | 短写、空文件、写失败、覆盖中取消、竞态和重试冲突已有测试。真实本机 OpenSSH 双向确认覆盖，读回内容和 0640 权限，核对无临时文件。 |
| F2 | 部分实施 | 已在任务中记录已提交文件，上传目录第二项取消后可仅传剩余项，源变化和目标删除均阻断。SFTP 合计 47 项通过。仍需下载目录中断专项、冲突处置 UI 与外部服务器验证。 |
| R2、C2、C3、F3 | 未完成 | 原生矩阵、冻结候选长测、复杂连接及强校验不能由本轮结果替代。 |

- `npx tsc --noEmit`、`npm run build`、`git diff --check` 通过。
- `npm test -- --run` 100 个文件通过，1,197 项通过，默认跳过独立压力测试 1 项。
- `ROCKER_SOAK=1 ROCKER_SOAK_DURATION_MS=60000 npx vitest run electron/ssh/terminal-soak.test.ts` 196 次恢复，0 失败，资源回到基线；短测无 RSS 中位数结论。
- `node scripts/verify-openssh-local.mjs --electron` 通过。隔离 Linux 账户回环加密私钥、双 PTY、目录双向 SHA-256 对照、覆盖、PF 服务重启、资源释放，以及无界面 Electron 冷启动、Vault、xterm、SFTP、转发页面关闭、多窗口与重启。摘要是脚本断言，不是已交付的运行时摘要功能。
- `node scripts/verify-storage-compatibility.mjs` 的 v0.7.2、v0.8.0、v0.8.1-rc.4 和 rc.5 旧源码与 JSON 往返均通过。未执行安装包升级和回退。

## 2026-12-18 五项实施与验证

开发分支 `release/v0.8.1-rc.5`，HEAD 仍为 `2b0e8e21b9bdb51072800f310bfcedce127ab01e`。验证对象为本机开发工作树，测试中的 SSH 端点只监听回环地址。未发布、未推送、未修改版本号。

| 序号 | 结果 | 本机证据 |
| --- | --- | --- |
| 1 配置及 Agent | 已实施受支持子集 | `config-files.ts`、`config-import.ts` 和 `ssh-config-import.ts` 处理受限 Include、别名、跳板依赖、分页确认、按项选择与提交前复核。测试包含只改 Include 注释、主机并发修改、取消、路径越界和重复导入。Linux 临时 ssh-agent 实际签名并通过 OpenSSH 登录。 |
| 2 交互认证 | 本机通过 | `connection-config.ts`、`auth-prompts.ts` 和 `AuthenticationDialog.tsx` 覆盖多轮输入、密码后 MFA、独立私钥签名后验证码、过期和跨窗口代次应答。生产构建 Electron 验证输入焦点、掩码、Enter、Escape。修复无系统密钥环时删除无凭据主机报错。 |
| 3 跳板及 Trust | 本机通过 | `routes.integration.test.ts` 用不同本机 SSH 测试服务器验证最多三跳、同目标握手共享、SFTP 列表、关闭其他租约后 PF 回显、单独探测、上游丢失后重建、跳板拒绝及中间密钥变化。系统 OpenSSH 验证在同一隔离 sshd 上嵌套 0 至 3 跳。 |
| 4 文件传输 | 本机通过 | 双向目录中断后重试，初次冲突跳过、保留两份或替换。UI 测试确认冲突处理保留校验选项。覆盖同长度损坏、校验中取消、原件保留、队列取消、错误释放并发槽和成功任务一分钟回收。 |
| 5 稳定性 | Linux 本机验证通过 | 30 分钟 SSH 恢复、720 轮高频混合负载和 2 小时连续混合负载均通过。实机、外部主机、真实休眠唤醒和冻结候选验收保留。 |

### 可复查的结果

- `npx tsc --noEmit`、`npm run build` 和 `git diff --check` 通过。2026-12-18 02:14:03 UTC 的 `npm test -- --run` 耗时 123.12 秒，102 个文件、1,224 项通过，单独启用的长测文件 1 项默认跳过。
- `npm run test:soak -- --duration-ms=120000` 与全量测试同时执行，390 次循环全部恢复，0 次失败，退出码 0，连接、终端、转发资源回到基线。短测没有可比较的 RSS 中位数。
- `node scripts/verify-openssh-local.mjs --mixed-smoke --agent --electron` 通过。混合负载 60,397 毫秒、6 轮，峰值 RSS 84,836,352 字节。双 PTY、SHA-256 下载、PF 目标服务重启、第二窗口隔离、资源回收均通过。Electron 在隔离用户目录验证冷启动、密钥登录、认证、Vault、双终端、SFTP、关闭转发页面、复制新窗口、退出重开和配置保留。
- `node scripts/verify-storage-compatibility.mjs` 通过 v0.7.2、v0.8.0、v0.8.1-rc.4 和 rc.5 各 8 类旧数据及中断、冲突导入。新版 Host 和模板、加密包格式另有存储测试。旧版往返只覆盖旧字段。写入扩展 SSH 选项后使用 v2 文档，旧版回退需恢复升级前备份。
- 前几次 30 分钟 SSH 与 2 小时混合负载运行收到 SIGTERM，退出码 143，没有完整结果。脚本已增加混合负载进度输出和中断清理。下列结果来自重新开始的独立运行，不拼接中断前的数据。
- `npm run test:soak -- --duration-ms=1800000` 于 2026-12-18 02:16:34 UTC 开始，约 02:46:35 结束，耗时 1,801.03 秒，退出码 0。6,123 次循环，6,123 次恢复，0 失败。峰值 1 个连接、3 份租约、2 个终端通道、1 个转发监听。结束后资源计数回到基线。RSS 中位数从 212,086,784 增至 250,200,064 字节，增长 17.97%，低于 25% 门限，未回到初始内存水平。该用例使用固定解析结果及本地 SSH 测试服务器，不覆盖长时间多跳或真实休眠。

- `node scripts/verify-openssh-local.mjs --agent --mixed-stress --electron` 退出码 0。固定 720 轮，每轮等待 125 毫秒，实际混合负载耗时 108,211 毫秒。每轮检查终端回显、转发请求、SHA-256 下载、内容及活动任务数。保留的一分钟内成功记录峰值 403，末轮 402，离开窗口后资源计数归零。工作进程 RSS 的早期和末段中位数为 84,193,280 和 114,806,784 字节，增长约 36.4%。早期样本在任务尚未开始过期时采集，未测释放后的 RSS，不能据此判断内存长期稳定。该项只验证高频操作和资源计数。

- `node scripts/verify-openssh-local.mjs --agent --mixed` 于 2026-12-18 03:07 UTC 启动，约 05:07 UTC 完成，退出码 0。单次连续运行 7,207,131 毫秒，完成 719 轮。每轮检查终端回显、PF 往返、SHA-256 下载及内容、两条连接、零待处理选择和零运行中传输。保留任务数峰值 10，后段每分钟采样均为 6。结束后连接、终端、SFTP 和转发资源计数均归零。RSS 基线和末段中位数分别为 76,226,560 和 84,811,776 字节，增长约 11.26%，峰值 84,811,776 字节。第 552 至 714 轮的分钟采样保持在峰值。该结果覆盖 Linux 回环后端，未在原生桌面连续操作两小时。此前中断在第 288 轮的运行未计入结果。

### 2026-12-18 冻结前审计：连接复用和配置迁移

本轮仍在 `2b0e8e2` 的开发工作树验证，未打标签或发布。上面的 30 分钟、720 轮和 2 小时数据均早于本次修改，不能当作冻结版本的验收结论。

| 场景 | 修复前观察 | 本轮处理和复查位置 |
| --- | --- | --- |
| 忘记直连主机 | 新 SFTP 租约绕过确认复用原连接 | `connection-requests.ts` 区分查询无记录与未查询，按每段已核验指纹检查复用。`routes.integration.test.ts` 验证拒绝新请求后旧终端仍可执行命令。 |
| 迁移多跳路由 | 导出漏掉中间段和目标的作用域指纹，误收同名直连指纹；跳过 Host 仍可替换 Trust | `route-plan.ts` 和 `config-bundle.ts` 共用建链、导出、导入的地址算法。`config-bundle.test.ts` 覆盖复制跳板后的地址变化、新地址冲突和跳过。 |
| 配置损坏 | 缺失跳板、成环、缺失 profiles 会回退到旧直连；截断后可能恢复旧指纹 | `host-store.test.ts`、`host-key-store.test.ts` 验证无效路由阻断和成功写入后的最新备份恢复。`config-import-journal.test.ts` 覆盖 v2 路由回滚、未知版本阻断及 v1 兼容。见[恢复边界](../specs/2026-12-17-rocker-ssh-and-transfer-reliability.md)。 |

- `npx tsc --noEmit`、`npm run build`、`git diff --check` 通过。`node scripts/verify-storage-compatibility.mjs` 对 v0.7.2、v0.8.0、v0.8.1-rc.4 和 rc.5 各 8 类旧数据、导入中断和导入冲突复测通过。
- `node scripts/verify-openssh-local.mjs --agent --mixed-smoke --electron` 退出码 0。Linux OpenSSH 验证 Agent、0 至 3 跳、删除信任后拒绝新请求且旧终端仍可执行命令、4 条真实 Trust 记录的导出筛选。混合负载 60,164 毫秒、6 轮，峰值 RSS 85,188,608 字节。SFTP、PF 服务重启、窗口隔离、资源归零及无界面 Electron 冷启动、Vault、交互认证、终端与重启检查通过。
- `npm test -- --run` 首轮输出全部常规用例通过，但进程退出码为 143，不计为成功。07:26:28 UTC 独立重跑耗时 94.43 秒，退出码 0，102 个文件、1,235 项通过，独立长测 1 项默认跳过。

### 2026-12-18 第二轮审计：Agent MFA、SFTP 和窗口释放

- 修复前，Electron 的 Linux ssh-agent 签名得到测试服务器部分成功确认后仍返回 `authentication`。修复后真实 Agent 签名、验证码提交、Escape 和服务器拒绝均通过。`agent-mfa.integration.test.ts` 另用内存签名和回环服务器验证拒绝、不支持验证码、签名前提前报告部分成功时均不弹框。依赖升级限制见[设计边界](../specs/2026-12-17-rocker-ssh-and-transfer-reliability.md)。
- 修复前，上传和下载在等待覆盖确认期间被替换的目标均被覆盖。现在目标元数据变化时任务失败并保留新内容。回归覆盖双向保留两份、目标为目录、取消重试、关闭占用三个传输槽和一个排队任务的窗口、另一窗口的排队下载完成和租约释放。
- `npx tsc --noEmit`、`npm run build`、`git diff --check` 通过。`npm test -- --run` 07:41:47 UTC 开始，125.86 秒，103 个文件、1,243 项通过，独立长测 1 项默认跳过，退出码 0。
- `node scripts/verify-openssh-local.mjs --agent --mixed-smoke --electron` 退出码 0。6 轮、60,259 毫秒，峰值 RSS 83,070,976 字节；OpenSSH 直连与三跳、Trust、双 PTY、SFTP、PF、窗口隔离和资源归零通过。MFA 端点为本机协议测试服务器，不是外部主机。当前阶段结束后暂停，未冻结候选或重新执行长测。

### 仍需验收

Windows 和 macOS 原生安装、升级回退、凭据保护、系统 Agent、任务栏和休眠恢复，以及授权外部 SSH/MFA、跳板链、跨网络中断、异构 SFTP 服务器的权限和替换语义。回环协议测试与无界面 Electron 不覆盖这些场景。支持的指令、Agent 身份上限、共享粒度和目录重试限制见[实施范围](../specs/2026-12-17-rocker-ssh-and-transfer-reliability.md)。
