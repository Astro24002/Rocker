# Rocker 架构与源码导航

[文档中心](README.md) · [开发规范](../CONTRIBUTING.md) · [问题台账](maintenance/2026-12-22-legacy-audit.md)

范围：v0.9.0 核心结构与后续主干维护。链接指向当前检出的源码，发行版差异以相应标签为准。

## v0.9.1 · 认证与断线恢复（主干，未发布）

- [备用密码读取](../electron/ssh/connection-resolver.ts)在用户确认后单独进入主进程串行队列。主机快照变化、凭据库不可读统一返回脱敏的 `configuration`，不当作用户取消或密码被服务器拒绝。复查主机后、返回密码前和暂存新密码前检查请求是否已取消。连接测试、PF 和 SFTP 新建连接仍只允许临时输入，不读取或更新已保存的备用密码。
- [终端启动](../electron/ssh/terminal-session-manager.ts)在取得租约前也可能被取消。当前尝试取消时沿用手动取消路径，结束活动计数并发送一次 `disconnected/cancelled`；已保存主机的会话可手动重连。旧尝试不能结束新尝试，首次直连失败仍不创建主机。
- [重试调度](../electron/ssh/connection-retry.ts)以一次断线为计数单位。持续重试改为最多 8 次时，第 8 次仍可执行，超限且尚在排队或解析配置的重试结束并保留最近的网络、DNS 或超时原因。已开始的握手允许完成。关闭自动重连仍取消进行中的重试，不中断首次握手或正常连接。

### SSH 打开与关闭的顺序

[终端 IPC](../electron/ipc/sessions-handlers.ts) 在查询已保存主机或解析首次登录密钥前登记打开请求。关闭只取消同一窗口、渲染代次、会话 ID 的待查请求，不等待存储返回。每次打开独立登记，迟到的查询结果不能唤起新会话。注销 IPC 时取消所有仍在查询的请求。

[密钥解析](../electron/ipc/identity-handlers.ts) 在进入写入队列后及读取口令前复核请求。已经提交给存储的读取可结束，但其结果不能在取消后发起认证、打开 PTY 或保存主机。交给 `TerminalSessionManager.open` 时同步登记会话，之后关闭仍由原有会话管理器处理。见[生命周期测试](../electron/ipc/register.test.ts)及[主进程回环测试](../electron/application/startup.integration.test.ts)。

### PF / SFTP 页面在重试终止后的恢复

主进程的 `lost`、`retrying` 仍保留原连接租约。只有 `failed` 表示连接管理器已经丢弃租约。按窗口、渲染代次和连接 ID 结束旧的页面历史记录，保留页面与主机绑定，不在失败回调中登录。新租约通过原有解析、Host Key 验证和认证流程取得，关联新连接历史。

- [SFTP](../electron/sftp/sftp-manager.ts)：终止旧目录操作并作废未提交的选择与冲突确认。已有传输任务单独管理，不重放写入。原 `sftp.open` 的第三个参数除可选终端上下文外，接受字面量 `refresh`，仅由已有的远程刷新操作传入。已失效的页面可借此重新取得租约，再读取原目录；传输收尾的自动刷新不能发起重新认证。旧调用与终端目录校验不变。
- [PF](../electron/ports/port-service.ts)：下次探测先恢复页面租约，再使用短期探测租约。探测完成只释放后者，不会因返回结果就关闭新连接，也不会自动重启失败的转发。
- 同页并发恢复共用一次页面申请；关闭期间取消申请，不能复活旧页面或释放其他页面的租约。见[断线回环测试](../electron/ssh/workspace-recovery.integration.test.ts)。

### SFTP 打开与关闭的顺序

[SFTP IPC](../electron/ipc/sftp-handlers.ts) 在等待主机查询之前登记每次打开请求。关闭会立即取消同一窗口、渲染代次和工作区的全部待查请求。底层主机读取可继续完成，迟到结果不会查询终端目录或申请连接。重新打开同名页面使用新请求。注销 IPC 处理器时清理全部待查请求。查询通过后仍校验窗口归属，后续连接申请与取消沿用 `SftpManager`，不改变传输任务的生命周期。

PF 和 SFTP 申请工作区连接失败时，通过[共享错误处理](../electron/ipc/guards.ts)仅返回固定说明和白名单分类。诊断分别记录 `forwarding/open-failed` 和 `connection/sftp-open-failed`。PF 探测在等待页面租约期间被关闭也归为 `cancelled`。这些处理不改变文件操作错误或连接测试结果。

### PF 探测失败与诊断

[远程命令](../electron/ssh/remote-command.ts)在通道打开和结束时核对发起命令的 SSH 客户端实例。断线清理、同一连接 ID 下已换客户端的迟到回调都按 `network` 结束，丢弃已收到的部分输出。当前客户端返回 0 或省略退出码时接受输出。信号中断归为 `channel-error`，非零退出码归为 `command-failed`。

[PF 探测](../electron/ports/port-service.ts)仅在 `ss` 没有可解析结果、命令非零退出或旧接口返回无分类错误时尝试 `netstat`。断线、超时、取消、输出超限和通道异常直接结束本次探测。[IPC](../electron/ipc/forwarding-handlers.ts)沿用窗口归属校验，失败时仅向调用方和 `forwarding/scan-failed` 诊断传递白名单内的原因，无法识别时使用 `unknown`。不包含远端错误原文、命令或输出。

## v0.9.0 Hosts

[凭证设计](design/specs/2026-12-27-hosts-credentials.md)与[实施计划](design/plans/2026-12-27-hosts-credentials.md)：`rocker.json` 新增可选的 `identities` 与主机 `keyId`，旧版单机路径无需迁移。`identity-handlers.ts` 将本次系统文件选择结果绑定到窗口及其运行代次，在主进程校验私钥。列表仅返回名称、文件名、类型、引用主机和 ID。口令由 `CredentialVault` 以 `identityPassphrase` 保护，绑定和更新同时维护受保护的逐主机口令。写入沿用串行队列与主机事务日志，引用中禁止删除。配置包保留逐主机路径和原有凭据导出规则，移除本机 `keyId`。

编辑页只查询是否存在已存密码。用户请求显示时，主进程校验聚焦主框架、主机和当前窗口所有权，渲染端独立保存短时显示值，忽略失焦、切换或超时后的响应。显示值与主动修改的输入分离，不回填到配置、日志或提交载荷。

[Hosts 快速连接](design/specs/2026-12-26-rocker-hosts-quick-connect.md)只在本地提取目标。唯一匹配复用主机配置并打开新终端；未保存目标通过 `firstLogin` 在内存中认证，PTY 成功后进入原有主机写入事务。离线编辑仍走 `hosts.save`。主机新增可选 `initialDirectory`，缺省不改变行为，无强制迁移；旧版重新保存可能丢弃该字段。

新交互终端的 `terminalLogin` 是主进程内部的请求上下文，非 IPC 参数。只有目标主机在信任验证通过、认证方法允许、用户确认后才读取备用密码。旧值被拒后可重输一次；PTY 就绪后确认窗口、连接代次、主机快照和旧密码仍匹配，经原写入队列及回滚日志更新。首登在原事务中一并提交。测试连接、跳板、恢复、PF 和 SFTP 不使用这条持久化路径。

仅显式设置绝对路径时探测 Unix shell。支持 `/bin` 或 `/usr/bin` 下的 sh、bash、dash、ash、ksh、zsh，要求 `/bin/sh` 和带 PTY 的 exec。路径按 UTF-8 字节编码成八进制数据，在远端进入目录后启动交互 shell，不向前台进程注入按键。此方式不是 login shell，启动文件可能再次改变目录。探测或 exec 请求被拒走普通 shell，目录不存在或无权限则保留服务器默认目录。附属 SFTP 仍探测实际目录。

## Hosts 单文件导入

v0.9.1 主干在[表头识别](../electron/ssh/host-table.ts)时只检查首个非空逻辑行。若引号外同时有逗号与制表符，分别按 CSV 和 TSV 解析表头，核对 `Label`、`Hostname/IP` 与列名唯一性。只有一种合法时采用该格式，两种都合法时按表头的物理起始行报错，防止凭据被映射到可见列。数据行仍按同一格式严格检查列数，不逐行猜测，不修剪凭据内容。

[导入弹窗](../src/features/hosts/ImportHosts.tsx)通过 [IPC](../electron/ipc/host-import-handlers.ts) 选择一个文件。主进程执行[格式识别与源数据解析](../electron/ssh/host-import.ts)，表格凭据、备注、完整私钥路径不进预览，缺失的密钥需通过系统选择器替换。窗口与渲染代次绑定预览令牌，预览期间只保留文件引用、选择的路径和摘要。更换成功、取消或提交使旧令牌失效。

主进程在串行队列内重新读取文件（含 OpenSSH Include），核对文件和已存主机摘要，用[共享规则](../src/shared/host-import.ts)复验选中行。新 ID 仅引用本批所选跳板，不因名称相似绑定本地主机。批量写入走 `HostStore.appendReviewed`、`CredentialVault.importValues` 与 `HostMutationJournal`，不引入新数据格式，不触发认证和信任变更。见[设计](design/specs/2026-12-29-rocker-import-hosts.md)。

## SSH 终端偏好

侧栏[点击输入](design/specs/2027-01-02-terminal-click-focus.md)复用会话激活和终端命令表面。仅鼠标主键点击已连接 SSH 时请求聚焦。[工作区焦点](../src/app/commands/use-workspace-focus.ts)在 React 提交目标终端的布局阶段消费一次请求，检查按钮焦点、导航、会话 ID、连接状态、通道代次及弹窗。切换不再等待定时器；校验失败即丢弃，不在重连后补聚焦。键盘激活仍可继续在侧栏导航；不向 PTY 补发按键，不改变 SSH 租约。

- [主题目录](../src/shared/themes.ts)统一存储校验、IPC 和选择器。旧主题在读取时回退，原文件在下一次保存设置时更新。详见[森林主题设计](design/specs/2026-12-29-forest-ink.md)。
- Forest [只描边常规字](design/specs/2026-12-29-forest-regular-ink.md)。DOM 回退按 `xterm-bold`、前景类名和内联 RGB 区分字形。WebGL 插件缺少公开的逐字形绘制入口，[构建适配](../build/terminal-ink.ts)只替换 addon-webgl 0.19 模块内两处字形缓存绘制调用，传入 `isBold()` 标记。升级依赖时须复查适配和 DOM 选择器，复验两种渲染路径。描边不参与测量，也不写入终端缓冲区。
- [终端字体](design/specs/2026-12-30-rocker-select-fonts.md)沿用 terminalFont。设置预览和终端通过 resolveTerminalFont 将旧值映射到五个内置族，不枚举系统字体，不迁移原值。新选择保留 Rocker 前缀以隔离本机同名字体。按需加载 400/700 后原位重新拟合；构建将字体及 public/licenses 一起分发。

- [终端视图](../src/features/terminal/TerminalView.tsx)初始化时固定行高 1.0，切换 xterm 缓冲区不再触发行高重排。[终端网格](../src/features/terminal/terminal-grid.ts)在 WebGL 激活失败、上下文丢失或画布缩放异常时原位回退 DOM。沿用同一个控制器、搜索、缓冲区和 PTY，行列变化由原有 FitAddon 和尺寸去重链路处理。详见[设计](design/specs/2026-12-29-sftp-toolbar-terminal-density.md)。

- [共享偏好](../src/shared/terminal-settings.ts)定义字段、范围及只读脚本。设置 IPC 仅传合法更新，旧快照按字段补默认值，不重写旧光标或显式铃声。`confirmMultilinePaste` 仅为旧格式保留，不能关闭新保护。
- [粘贴入口](../src/features/terminal/use-terminal-paste.tsx)在窗口失焦、可见性、活动会话或通道代次变化后丢弃旧请求。只通过当前 xterm 的 `paste` 进入原输入链路。换代清除旧的括号模式。用户确认前不向 PTY 写入，不记录剪贴板内容。
- [OSC 52](../src/features/terminal/osc52.ts) 仅在渲染进程处理。控制器在输出入队和 xterm 解析时检查活动终端、焦点与通道代次。只接受 `c` 或默认目标、最多 100 KiB 的 UTF-8 纯文本，通过 `writeText` 异步写入；不响应查询，不经过粘贴入口，不阻塞输出确认。见[设计与信任边界](design/specs/2026-12-30-rocker-osc52.md)。
- [高亮](../src/features/terminal/terminal-highlights.ts)只在可见普通缓冲区按帧装饰默认前景色单元，每视口最多 512 处。不修改输出、搜索索引或复制文本。跨物理行拆开的词不合并。
- 主进程对新 SSH transport 设置保活，对新 PTY 声明 `TERM`，不替换 xterm 引擎。优先读取已有平台和 SSH 提示，允许探测且信息不足时才在同一连接另开只读 exec（1.5 秒、4096 字节），不向交互终端输入命令。按 Client 缓存，按会话代次发送平台枚举，不持久化原文。失败时不阻断登录。详见[设计](design/specs/2026-12-28-rocker-terminal-settings.md)。

## 功能区 SFTP

[窗口导航](../src/app/navigation/workspace-navigation.ts)用 `hosts` 表示空栏、`local` 表示本地、会话 ID 引用独立远程页。选择器与导航层都拒绝重复本地或同 Host ID。双栏只保存在窗口内；从 Hosts 或独立新窗口直达时指定本地和目标主机。

[ContentStage](../src/app/workspace/ContentStage.tsx) 仅在选中本地后读取桌面，跨页保留本地目录、检索与隐藏文件开关。独立远程页按会话 ID 保持挂载，切换来源不释放后台连接和任务。关闭远程仍走既有传输确认。文件名高亮与日期格式只影响显示，实际路径和排序时间不变。SSH 附属和脱离终端的文件页不使用这组选择器。

<a id="remote-copy"></a>

**通道断开与收尾**　主进程在 SFTP 通道交给任务时开始监听 `end`、`error` 和 `close`。任一事件到达后，后续操作（包括异常路径中的句柄关闭、暂存清理）不得再向该通道排队，否则可能永远收不到回调。该状态只跟随通道对象；同主机的其他通道和重试获得的新通道不受影响。资源释放仍独立等待 `close` 或报告清理超时。断线不视为复制成功，不主动重连清理，不删除已有目标。

**跨主机复制（开发版）**　见[设计](design/specs/2026-12-30-sftp-remote-copy.md)和[实施计划](design/plans/2026-12-30-sftp-remote-copy.md)。仅在独立 SFTP 拖到对侧不同主机时调用 `sftp.copyRemote`。主进程核对两个工作区的窗口和渲染代次，派生文件名，冲突返回一次性选择标识。取消或关闭任一工作区使未提交的选择失效。副本依次使用 `_copy`、`_copy_2` 至 `_copy_99`，全部占用时用本机时间 `_vYYMMDDHHmmss`，仍冲突则停止。文件保留最后一个扩展名。没有目录替换操作。

目标任务复用传输队列，两端各取独立租约，按 64 KiB 分块读写，不在本机落盘。两端参与关闭保护，只在目标栏管理任务。新根目录和单个文件在同级隐藏 `.rocker-<uuid>.part` 中完成后改名。合并先检查目标树中涉及的类型，再逐文件提交。符号链接、特殊条目、类型冲突及可检测的版本变化中止复制。重试比对清单和已提交项，沿用原目标快照。检测依赖远端大小、修改时间和模式，无法排除同秒同大小修改、路径别名或外部进程并发改写。没有目录级事务或跨重启续传。取消时尽力清理本次暂存，断网后可能残留。原有本机上传下载、同栏移动、SSH 附属视图及存储格式不变。

Windows 本地栏显式打开「此电脑」时，沿用 `sftpListLocal` 通道，附加可选视图参数 `computer`，不传文件路径。主进程校验平台与窗口所有权，通过 Electron 系统路径和[驱动器查询](../electron/sftp/windows-locations.ts)返回位置清单。静态 PowerShell 查询只读取固定盘卷标，失败回退为 `fsutil` 枚举盘符，不接收渲染端脚本。此视图没有目录路径和文件表格，不接受拖放。选择位置后用真实路径读取目录，忽略过期结果。路径栏只读，复制不触发导航或执行命令。

进入「此电脑」时清空本地文件选中态；真实目录列表返回时不再异步清空，以免覆盖用户对首个可见行的点击。

## 主机端口转发详情

[规则列表](../src/features/ports/forwarding-list.ts)先按当前主机全部已配置规则的有效远程端口计算区间总数和运行数，再应用文本和区间条件统计状态。对命中文本却未通过区间或状态筛选的规则，按区间和实际状态汇总一次。点击提示只改本地筛选。弹窗挂载时复制关键词，之后独立维护搜索和勾选。显示已配置命中与清空关键词均复用探测结果，不调用 IPC。详见[搜索设计](design/specs/2026-12-28-pf-search.md)。

主机详情的[远程服务弹窗](../src/features/ports/ServicePicker.tsx)按主机、规范化远程地址和端口匹配完整规则集。搜索和显示全部只影响弹窗。多个本地端点指向同一服务时分别绑定各自的规则和运行实例。弹窗复用窗口的 usePortDiscovery、ForwardingSwitch 和现有编辑器，关闭时仅清理视图状态。详见[探测设计](design/specs/2026-12-27-pf-service-discovery.md)。

[文字开关](../src/features/ports/ForwardingRow.tsx)复用窗口内的 [useForwarding](../src/features/ports/use-forwarding.ts) 事件和并发保护。启动和重试引用配置 ID，停止与恢复引用运行实例 ID。编辑入口移至远程端口，复制命令复用已保存配置的参数校验。总览仍按进入或刷新时的顺序展示最近三条，保留孤立配置的清理入口。无 IPC 和存储变更。详见[详情设计](design/specs/2026-12-27-pf-detail.md)。

## Windows 标题栏与多屏窗口

[窗口管理器](../electron/windows/work-area-maximizer.ts)按 BrowserWindow 保存普通窗口边界、原工作区和当前目标屏幕。Windows 标题栏保留原生拖动区。仅在 WM_NCLBUTTONDBLCLK 命中 HTCAPTION 时采样鼠标所在屏幕，待原生消息处理后切换一次，避免重复处理同次 maximize。按钮沿用现有窗口 IPC，按 Electron 逻辑坐标计算显示器与窗口的相交面积，以目标 workArea 设置边界。

原生拖动完成后才重新选屏。跨屏还原使用初始快照，避免往返小屏时反复缩小。显示器拔除或工作区变更时检查标题栏可达性。关闭窗口时取消待处理回调。存储仍使用普通窗口边界，无需迁移。标题栏颜色随终端或附属 SFTP 的主机主题变化，功能页继承工作区颜色。详见[多屏交互设计](design/specs/2026-12-27-rocker-window-titlebar.md)。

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

F03（v0.9.0）：SFTP 目录项的路径和名称按原值传递。远端按 POSIX 解析，不能用 `trim()` 把末尾空格或制表符去掉；只对搜索、空输入判断等使用裁剪。自动下载的目标名在拼接前按[本地名称规则](../electron/sftp/download-name.ts)检查，递归下载在准备清单时检查。Windows 拒绝尾部点或空格、设备名及不支持的字符，不擅自改名。用户在另存为窗口明确选择的本地目标仍以系统返回为准。不会自动识别大小写或 Unicode 规范化不同但在目标卷上等价的名称。

[SFTP 管理器](../electron/sftp/sftp-manager.ts)在同一进程内按主机 ID 和远端目标路径协调上传、移动、改名。同名写入冲突直接报忙，成功、失败和取消都释放占用；不同路径可以并发。移动在执行时（包括重试）和改名共用同一通道内的 `lstat` 与 `rename`，只把 SFTP 的文件不存在状态视为空位，失效符号链接也占用名称。这不是服务器端锁，不覆盖其他进程、不同主机别名或父目录变化。

[上传提交](../electron/sftp/file-commit.ts)修改临时文件权限后重读类型、大小和普通权限位，未生效则不替换原件。取消或清理通道失效时，只在原 SSH 连接上另开限时通道尝试删除本任务创建的 `.part`，不主动重连，不删除目标。未收到重命名回执不代表服务端未执行；先刷新并核实两端内容，再决定是否重试。

SFTP 主进程将任务记录与单次传输的运行资源分开。清理成功就释放控制器、执行 Promise 和该次覆盖授权。成功记录仍在一分钟后过期；失败或取消保留重试所需信息（含路径、目录进度），直到用户点 × 或所属窗口的运行上下文被释放，不写入磁盘。切页不是清除操作。

底栏和任务列表的 × 通过 [SFTP IPC](../electron/ipc/sftp-handlers.ts) 发送任务 ID 和尝试序号；窗口及渲染代次取自调用方。主进程拒绝清除活动任务，等待清理完成后再次核对记录和序号，只移除匹配项，不操作文件。界面等确认后移除该次记录，并忽略尚未返回的列表快照中的旧项。清理异常时保留错误，不把异常当作已清除。

[主进程启动入口](../electron/main.ts)按[用户数据目录](../electron/storage/user-data-directory.ts)装配主机、设置、信任、历史、转发和凭据存储。保存的密码与私钥口令由[凭据保护层](../electron/storage/credentials.ts)管理。主机配置、路径和日志也可能包含敏感信息，不能把整个数据目录用作公开测试夹具。

启动、重试、列表刷新、收藏、复制和 OpenSSH 导入统一经 [toRendererHost](../electron/ipc/bridge-contract.ts) 返回主机资料。关于私钥文件只返回 `hasIdentityFile`，不回传 `identityFile`。显式选择或输入新路径时，编辑器把路径交给主进程，保存后的列表不保留该路径。未换钥时由 [HostStore](../electron/storage/host-store.ts) 在写入时读取当前路径，路径已清除则拒绝过期的保留请求。主机副本不继承私钥。诊断导出不包含私钥字段；用户主动导出的配置模板仍包含路径，不能当作脱敏日志分享。

[主机编辑器](../src/features/hosts/HostEditor.tsx)按一次编辑隔离草稿和文件选择结果。新增与编辑使用带卡片预览的弹窗；首次直连使用轻量登录框，目标来自已解析命令，默认端口 22。高级设置折叠时保留原值。旧 Agent、交互认证和已有跳板链路仍可编辑。

- 普通登录默认使用密码，密码和私钥口令可同时保存，有私钥时优先私钥。已保存的路径保持隐藏，留空保留，点 × 并保存才解除关联，磁盘上的密钥文件不变。
- 主动登录终端的目标主机通过信任校验、私钥不可用或被拒且服务器允许密码时，[认证处理器](../electron/ssh/connection-config.ts)先询问是否切换。确认后才读取回退密码，最多尝试一次，缺失或被拒时提示输入。PTY 就绪后首登随主机保存；已有主机更新密码前复核窗口、连接代次、主机资料和原凭据，写入失败单独告警。后台恢复、跳板、PF、SFTP 不接入这条更新路径。
- 字符集仍是主机资料中的偏好，未增加 SSH 字节流转码。主机主题独立于旧配色字段，保存主机成功后再经[设置 IPC](../electron/ipc/settings-handlers.ts)校验并写入 `hostThemeOverrides`。恢复全局主题时移除对应项。沿用原存储格式。

[JSON 存储](../electron/storage/json-store.ts)的单文件写入保护不等于跨存储事务。v0.9.0 的[主机保存或删除](../electron/ipc/hosts-handlers.ts)使用[恢复日志](../electron/storage/host-mutation-journal.ts)。具体行为如下：

1. 在主进程变更队列内检查凭据保护状态、引用、窗口和转发归属。离线建卡不提供凭据时不要求解锁。首次直连在 PTY 建立后才进入保存流程。SSH 目标与凭据在同一队列解析，网络握手、Host Key 提示不占用队列。
2. 在数据目录 `.host-change/` 暂存受影响的主机、凭据或 Vault、转发文件以及各自 `.bak` 的原始字节。仅保存已有的加密凭据文件，不导出明文密码或私钥。`pending.json` 只包含格式版本、固定文件编号、摘要或原文件不存在标记。快照含主机资料，按敏感数据保护，不上传。
3. 删除先完成存储写入，再停止发起窗口所属的转发和探测。已有其他窗口持有的活动规则或启动请求时拒绝删除。移除 `pending.json` 表示提交；其后清理临时副本。异常时恢复原文件及 Vault 内存，不能把第二种凭据的清理失败当作成功。
4. 冷启动在加载各存储前恢复未提交事务，先校验全部快照。校验或恢复失败时阻断后续队列操作；保留整个数据目录和标记，检查磁盘及权限后用同一版本重试。不要手工删除标记或用不识别标记的旧版打开半提交数据。

边界：依赖单实例、单主进程写入。不要在恢复前用外部程序改写这些文件。磁盘恢复不能复活已经停止的监听；若停止流程中途出错，检查规则并手动重启。该机制不保证断电或介质损坏时可恢复，不改变配置导入原有日志、各 JSON 格式或运行会话恢复策略。

## 回归入口

- 选择、切换与关闭：[应用测试](../src/app/App.test.tsx)、[IPC 测试](../electron/ipc/register.test.ts)。
- 传输与监听：[SFTP 回环](../electron/sftp/sftp-manager.integration.test.ts)、[转发测试](../electron/ports/forwarding-manager.test.ts)。
- 冷启动与兼容性：[启动集成测试](../electron/application/startup.integration.test.ts)、[历史存储往返](../scripts/verify-storage-compatibility.mjs)。
- 主机跨存储提交：[中断与损坏恢复测试](../electron/storage/host-mutation-journal.test.ts)、[主进程故障注入](../electron/application/startup.integration.test.ts)。
- 平台与外部网络：[原生验收清单](releases/v0.8.1-native-acceptance-checklist.md)。浏览器预览不能作为 SSH 或 SFTP 实测证据。
