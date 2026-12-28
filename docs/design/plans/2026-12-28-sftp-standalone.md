# 功能区 SFTP 实施与验收

依据[确认稿](../specs/2026-12-28-sftp-standalone.md)。基线 `83d77ab`。旧版首开即读 Local，重复选择交换端点，文件筛选弹出，日期按相对日展示。

1. 先在 App 与导航测试复现旧行为。覆盖两种开栏顺序、禁选、本地延迟读取、复用、关闭、后台返回与附属隔离。检索和日期覆盖重复字符、大小写、跨年和无效时间。
2. `workspace-navigation` 记录两侧来源，不持久化。`ContentStage` 保留稳定的远程会话 key，共享本地目录仅在选择后启用。`SourcePicker` 与 reducer 双重阻止重复选择。继续由 RockerBridge 和主进程管理连接及传输。
3. 在 `SftpWorkspacePage` 的独立栏接入搜索、命中、日期和本地关闭。保留原始路径、表格排序、已有远程操作及关闭保护。按原型核对中英文、窄栏、键盘与选中行对比度。
4. 修改 Electron 回环脚本验证空栏、手动选择、重复禁选、两条真实 SFTP 浏览、关闭和复用；保留原有传输重试、清理和几何检查。同步中英文首页、架构和变更记录。运行 `npm run check:sync`、`npm run verify`、`git diff --check` 和 `node scripts/verify-openssh-local.mjs --agent --electron`。Windows/macOS 原生与授权外部主机另验。
5. 回退时成组撤销本主题的渲染层、测试、脚本和说明，不迁移用户数据，不移动标签。
