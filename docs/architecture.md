# Rocker 架构与源码导航

[文档中心](README.md) · [开发规范](../CONTRIBUTING.md) · [问题台账](maintenance/2026-12-22-legacy-audit.md)

范围：v0.8.1 及其维护分支的核心结构。链接指向当前检出的源码，发行版差异以相应标签为准。

## 从一次操作追到主进程

以同一主机打开第二个终端为例。侧栏需要新的会话项，远端需要新的 PTY，但不一定需要第二条 SSH 传输连接。

1. [React 应用](../src/app/App.tsx)与[会话操作](../src/app/sessions/use-session-actions.ts)处理选择和内容切换。右键菜单与快捷键复用[命令注册表](../src/features/commands/command-registry.ts)。
2. 渲染进程经 [RockerBridge](../electron/ipc/bridge-contract.ts) 调用 [preload](../electron/preload.ts) 暴露的能力。[IPC 注册入口](../electron/ipc/register.ts)分派请求，并把事件送回所属窗口。
3. [连接管理器](../electron/ssh/connection-manager.ts)判断能否复用连接。[终端管理器](../electron/ssh/terminal-session-manager.ts)管理 PTY，[xterm 工作区](../src/features/terminal/TerminalWorkspace.tsx)负责展示。即使共享连接，两个终端的输入、输出和目录也必须独立。
4. 正常关闭一个使用方时只释放它自己的[连接租约](../electron/ssh/connection-leases.ts)。最后一个租约释放后才因无人使用而关闭底层连接。关闭窗口、连接故障和应用退出另有清理路径。

## 哪一层负责什么

| 对象 | 代码入口 | 修改时必须验证 |
| --- | --- | --- |
| SSH 身份与认证 | [目标解析](../electron/ssh/connection-resolver.ts)、[主机密钥验证](../electron/ssh/host-key-verifier.ts) | 不能只按主机名复用连接；身份变化或未获信任时不得静默放行 |
| SFTP | [双栏界面](../src/features/sftp/SftpWorkspacePage.tsx)、[任务管理器](../electron/sftp/sftp-manager.ts) | 切页保留目录及活动任务；取消、重试或关闭一项不影响其他传输 |
| 本地转发 | [转发页面](../src/features/ports/PortsView.tsx)、[监听管理器](../electron/ports/forwarding-manager.ts) | 离开页面不停止监听；区分远端服务拒绝请求、SSH 断开和主动停止 |
| 窗口与退出 | [窗口管理器](../electron/windows/workspace-window-manager.ts)、[关闭流程](../electron/application/shutdown.ts) | 仅清理所属窗口的资源；切换可见内容不能触发窗口清理 |
| 冷启动与历史 | [启动快照](../electron/application/startup-workspace.ts)、[历史记录器](../electron/ssh/session-history-recorder.ts) | 历史记录不是活动会话，重启不能按旧记录自动建连 |

## 数据边界

[主进程启动入口](../electron/main.ts)按[用户数据目录](../electron/storage/user-data-directory.ts)装配主机、设置、信任、历史、转发和凭据存储。保存的密码与私钥口令由[凭据保护层](../electron/storage/credentials.ts)管理。主机配置、路径和日志也可能包含敏感信息，不能把整个数据目录用作公开测试夹具。

## 回归入口

- 选择、切换与关闭：[应用测试](../src/app/App.test.tsx)、[IPC 测试](../electron/ipc/register.test.ts)。
- 传输与监听：[SFTP 回环](../electron/sftp/sftp-manager.integration.test.ts)、[转发测试](../electron/ports/forwarding-manager.test.ts)。
- 冷启动与兼容性：[启动集成测试](../electron/application/startup.integration.test.ts)、[历史存储往返](../scripts/verify-storage-compatibility.mjs)。
- 平台与外部网络：[原生验收清单](releases/v0.8.1-native-acceptance-checklist.md)。浏览器预览不能作为 SSH 或 SFTP 实测证据。
