# Rocker 发布手册

### SSH 内存复核

- `--release-gate` 独占参数，保持客户端与测试服务同进程。仅接受 `ROCKER_SOAK_SUMMARY`；RC 与正式版时长见上表。每轮清理前的 RSS 进入中位数计算，基准区间为 `[5, 10)` 分钟，正式版末段为 `[25, 30]` 分钟。跨过截止时间才完成的轮次仍检查操作与清理，不用其超时样本补齐末段。分钟日志与退出时的内存不是门槛读数。
- 排查波动时在同一源码和环境分别执行 `npm run test:soak` 与 `npm run test:soak -- --isolate-fixture`，默认各 30 分钟。保留首次和重跑日志，比较轮数、重连、清理后计数及分段读数。隔离模式只输出 `ROCKER_SOAK_DIAGNOSTIC` 汇总：`rssMedians` 是客户端测试进程，`fixture.rssMedians` 是测试服务子进程；分钟记录的 `memory` 和 `fixtureMemory` 分别含 RSS、堆和外部内存，单位字节。两个进程各自含 Node 运行时，客户端还含 Vitest，不能简单加减或当作已安装 Electron 的占用。
- 两种模式都使用相同的双 PTY、受限 exec、转发、断线恢复和逐轮清理流程。隔离模式会增加进程通信开销，不能用它的结果替代发布测试，也不能仅凭短测判断内存泄漏。
