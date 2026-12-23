# Rocker 开发规范

## 本机开发与验证

准备 Node.js 24.x（至少 24.15）、npm 10+ 和含历史标签的完整仓库。开发版可能与安装版共用数据目录，使用独立测试账户和合成数据。以下命令在仓库根目录执行。若分支尚未合入维护脚本，先核对 [package.json](package.json)，不要将缺失的检查记作通过。

| 命令 | 用途 | 不包含 |
| --- | --- | --- |
| `npm ci` | 按锁文件安装依赖 | 不启动应用 |
| `npm run dev` | 启动 Electron 开发窗口 | 不代表安装版行为 |
| `npm run test:soak -- --duration-ms=60000` | 本机回环重连短测，默认客户端和测试服务同进程 | 60 秒不足以判断 RSS 增长 |
| `npm run test:soak -- --isolate-fixture --duration-ms=60000` | 单独进程运行测试服务，分别观察两端内存 | 仅诊断，不能用作发布证据 |
