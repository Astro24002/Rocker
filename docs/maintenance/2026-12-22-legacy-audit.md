# Rocker 历史问题台账与分支准入

2026-12-22 UTC · 维护基线 `v0.8.1` / `f4fe79f85d47ddb4cf0be3efd935e250cfe585cc`。检查对象为该提交与本机 `fix/v0.8.2-pf-lifecycle` 未提交工作树，以下本地验证不代表已发布。下一次复核保留本记录，新增日期、提交、证据和状态变化。

## 11. 2026-12-23 R01 测量隔离（Linux，Node 24.15.0，`f4fe79f` 加工作树，未发布）

- 原长测客户端和 SSH 服务共用一个进程，只有合并 RSS。首轮新增测试 11 通过、2 失败（无隔离参数和独立读数）；直接用 Node 加载测试服务时 `ssh2` 的 `Server` 具名导入失败，改用默认导入。末段边界另测 12 通过、1 失败：仅有 `1,800,001 ms` 样本仍得到中位数。修正后 `npm test -- tests/soak-runner.test.ts electron/ssh/soak-diagnostics.test.ts electron/ssh/test-fixtures/ssh-server.test.ts` 21 项通过，类型检查通过。
- 新增[独立诊断模式](release-process.md)，测试服务使用子进程，按轮采集两端 RSS，并检查退出。默认和发布仍同进程；逐轮清理增加待处理请求及完整服务端资源检查。正式版 30 分钟与 25% 上限不变。无应用端、用户存储或公共 IPC 变更。回退诊断工具时应保留末段时间上界和对应回归用例。
- `npm run test:soak -- --duration-ms=60000` 改动前 36 次重连，隔离初测 34 次。修正边界后并行复测：默认模式即使外部设 `ROCKER_SOAK_ISOLATE_FIXTURE=1` 仍返回 `shared`，36 次重连；显式 `--isolate-fixture` 返回 `ROCKER_SOAK_DIAGNOSTIC`，34 次重连。均零失败、资源回基线。最后一轮分钟日志的同进程 RSS 84,475,904 字节；隔离客户端测试进程 83,099,648 字节、服务端 94,068,736 字节。仅验证读数分开，不比较性能，不推算增长或归因。两者 `finalRssGrowthRatio` 均为 `null`。
- `npm run verify` 通过：同步检查覆盖 46 个实现文件、11 份变更记录；类型检查通过，1,370 项测试通过、1 项独立长测跳过，生产构建及 12 版历史存储通过。`node scripts/verify-openssh-local.mjs --agent --electron` 本机回环通过，覆盖双 PTY、SFTP 双向目录、PF 服务恢复、首次登录和冷启动。
- R01 保持开放。冻结提交的同负载 CI、30 分钟对照、Windows/macOS 和外部主机本轮未验。不将历史波动认定为已解决。
