# Rocker 端口转发实施计划：总览与主机详情分离

2026-12-20 · **P0–P4 已在工作树实施；本机验证见第 5 节，外部环境待验。** · [设计规格](../specs/2026-12-20-rocker-port-forwarding-design.md) · [会话侧栏计划](2026-12-20-rocker-session-sidebar-implementation-plan.md)

记录基线：`2b0e8e21b9bdb51072800f310bfcedce127ab01e`。以下差距根据当前工作树核对；实施前重新记录 HEAD 和未提交改动。原型 `pf-groups.html`、`src/pf-unified.tsx`、`src/pf-patchbay.tsx` 和对应样式只用于对照，不能将示例数组、前端模拟开关或演示命令作为生产数据源。

## P5 · 自适应主机卡片（2026-12-21 确认）

实施基线仍为 `2b0e8e21b9bdb51072800f310bfcedce127ab01e` 的现有工作树。以下要求替代旧总览的折叠分组、列排序与展开全部；P0–P4 记录保留作历史依据。

```text
Port Forwarding                     Search …   Refresh   New
All / Forwarding / Stopped / Error
┌ G11   address     View all 7 › ┐  ┌ G12   address     View all 5 › ┐
│ Local ── SSH ── Remote   Status │  │ Local ── SSH ── Remote   Status │
│       最近成功转发 ≤ 3 条       │  │       最近成功转发 ≤ 3 条       │
└────────────────────────────────┘  └────────────────────────────────┘
```

1. **PF15 · 记录来源。** 主进程监听成功启动、恢复的事件，在串行存储队列内按主机和规则身份写入可选 `lastForwardedAt`（UTC），不改配置更新时间，不新增 IPC。停止、失败、改名、重复点击已运行规则都不置顶。不重建已删除规则，记录写入失败不停止监听。
2. **PF16 · 取数。** 按 `hostId` 分组，先对全部规则检索和筛选，再按最近成功时间倒序每组取三条。不足三条时，无记录的旧规则按正在转发优先、创建时间倒序补位；同序按远端端口、规则 ID。总览状态计数不受截断影响，查看全部显示该主机完整规则数。
3. **PF17 · 展示。** 总览和详情铺满工作区，左右留白 24px。PF 容器宽度不超过 900px 时单列，达到 1360px 时三列，其余双列。保留状态、开关、操作菜单和错误日志。标题、查看全部和中心节点进入同一主机详情。无主机的遗留规则禁止进入详情。支持键盘、长名称与中英文。
4. **PF18 · 详情与验证。** 详情默认按远端端口升序显示完整规则，仅在这里提供探测与发现结果。返回恢复总览搜索、状态及滚动位置。覆盖新旧数据、启动/恢复/失败、检索第四条、窄屏、详情返回和真实本机转发持续可用。页面不管理连接与租约。

### P5 实施与验收记录（2026-12-21）

- PF15–PF18 已在工作树实施。`forwarding.json` 仍为 v1，旧记录无须迁移；本机活动时间不随配置导出或导入，不参与冲突判定。主进程仍独占监听生命周期。
- `npm run typecheck`、`npm run build`、`git diff --check` 通过。首次全量运行收到终止信号；重跑 `npm test -- --maxWorkers=4 --testTimeout=15000 --reporter=dot`：105 个文件、1288 项通过，默认跳过 1 项 SSH 长测。
- Chromium 使用实现组件和隔离样本验证：4 台主机、19 条规则显示 12 条；G11 详情 7 条。窗口宽度 1536/1280/1152px 双列、1040/820px 单列，无横向溢出。键盘进入、搜索未展示的规则、启动置顶、菜单 Escape、探测后返回通过。样本不进入生产数据。
- `node scripts/verify-openssh-local.mjs --electron` 在 Linux 本机通过：实际转发请求在返回总览和关闭 SSH 终端后仍可达；重复启动、占用端口失败不刷新时间，成功恢复后更新，冷启动时间保留且没有自动监听。未进行 Windows/macOS 实机、外部主机验证或发布。

## 1. 现状和改造边界

| 当前实现 | 目标与约束 |
| --- | --- |
| `src/app/navigation/workspace-navigation.ts` 从选中的 PF 会话推导 `host-port-forwarding`；`src/app/sessions/use-session-actions.ts` 创建或复用 PF 行 | 保留两个导航键，以总览或指定 `hostId` 描述 PF 页面；不再靠 `kind: "pf"` 行承载详情 |
| `src/app/App.tsx`、`src/app/workspace/ContentStage.tsx` 按功能或会话显示 `PortsView`；`src/components/Sidebar.tsx` 渲染会话 | 同一内容区按导航目标显示总览或详情，左侧只选中 PF 功能。会话选择仍由 `activeSessionId` 唯一决定 |
| `src/features/ports/PortsView.tsx` 按主机截取规则卡片，创建依赖 `session`，用会话 ID 打开发现工作区 | 共享规则操作，分离分组总览与配线板；创建依赖有效主机，发现工作区有独立标识 |
| `src/app/sessions/use-session-activity.ts` 读取总览、监听转发事件并同步 PF 会话 | 保留真实事件与总览数据，替换对 PF 行的同步；不改 SSH 输出与 SFTP 活动逻辑 |
| `electron/ports/port-service.ts` 管发现工作区，`electron/ports/forwarding-manager.ts` 管监听与转发租约 | 沿用 `electron/ipc/bridge-contract.ts` 和 `electron/ipc/forwarding-handlers.ts` 的能力及所有权检查，不增加公共 IPC |

身份不可混用：`hostId` 选主机，`profileId` 标识规则，`forwardingId` 操作运行实例，`workspaceId` 限定发现上下文。名称、别名和端口仅展示或检索。保持 `RuntimeOwner` 的窗口与代际隔离，不跨窗口接管运行实例。

## 2. 分阶段实施

### P0 · 锁定回归基线（PF01–PF03、PF10–PF13）

- [x] 记录现有两个入口、总览、旧 PF 行的打开、关闭、恢复、新窗口和事件回写路径。保留 SSH/SFTP 生命周期、命令启用与权限测试。
- [x] 先补目标行为测试。把“必须创建 PF 行”“每组只显示两条规则”“本地端口优先”等与新设计冲突的断言逐项映射到新验收项；在对应切换阶段替换，不能整组移除测试。
- [x] 固定下方样本，准备空主机、已删除主机、挂起、启动中、停止中及延迟请求用例。用可控 bridge 验证 UI，以主进程集成测试验证租约。

### P1 · 先解除发现工作区与会话 ID 的绑定（PF09–PF12）

- [x] 在窗口级 PF 控制器中管理当前详情的 `hostId`、独立 `workspaceId` 和请求代次。相同目标重复进入幂等，切主机或重新进入生成新标识，绝不把已绑定的标识改绑到另一台主机。
- [x] 复用 `bridge.ports.openWorkspace(workspaceId, hostId)`、显式 `scan({workspaceId})`、`closeWorkspace(workspaceId)`。不以 React 挂载触发扫描，不借助创建 PTY 获取连接。无终端场景走现有主机认证、信任及发现租约。
- [x] 离开详情、换主机、主机删除或窗口销毁时，由导航控制器与现有 owner 清理路径释放发现资源。处理打开未完成就离开、扫描中取消、失败重试和重复关闭。旧请求返回时检查 owner、主机与代次，必要时补释放旧句柄，不覆盖新页面。
- [x] 用集成测试证明发现工作区关闭不调用转发 `stop`、不释放监听租约、不触碰 SSH/PTY 和 SFTP；确认主进程仍在扫描结束或失败时释放临时资源。通过后再移除旧 PF 行的关闭依赖。

### P2 · 切换导航与兼容路径（PF01–PF03、PF11–PF13）

- [x] 用互斥目标 `port-forwarding` 或 `host-port-forwarding + hostId` 驱动页面及侧栏选中态。功能项总是打开总览，`session.port-forwarding` 和主机菜单统一调用按主机进入详情的动作。始终从菜单触发对象取主机，保留命令禁用条件。
- [x] 替换 `openPfSession`、`openHostForwardingFromHost`、`onOpenSession` 及异步保存、启动、事件回写中的 PF 行创建路径。只有用户导航或仍有效的新建完成操作可以改变页面；后台事件不抢焦点。
- [x] PF 页面不写入虚拟 `activeSessionId`。从 PF 返回会话沿用现有选择、关闭及回退逻辑。清理 PF 行专有的复制、重命名和关闭入口，不改其他会话菜单或关闭确认。
- [x] 兼容旧 `kind: "pf"` 记录和在途窗口启动请求：仅有效的显式打开或已选中旧目标转到对应详情，失效目标回总览并提示。其余旧 PF 行不生成页面或任务。旧选中 ID 失效时为会话列表选择有效回退或空状态；缺 `kind` 按 SSH。不得新增跨重启恢复或自动登录。
- [x] 保持 `electron/storage/forwarding-profile-store.ts` 数据结构与旧字段读取，旧 `autoStart` 不触发新增自动启动。无法解析主机的规则保留为不可启动的失联组，禁止同名重绑或静默删除。无需写入迁移脚本。

### P3 · 真实数据与分组总览（PF04–PF07、PF10）

- [x] 复用 `listOverview`、`list` 和 `onForwardingEvent`，以转发事件触发版本化快照刷新（与原计划的差异见第 5 节）。防止旧快照覆盖新事件；两个页面和功能区数字共用同一份状态，不重复订阅或计数。
- [x] 拆出纯函数测试搜索、状态计数、分组、数值排序、筛选中临时展开及清空恢复。实现共享表头、组摘要、单组和全部折叠。总览状态放在窗口内，返回时待列表布局后恢复滚动，不持久化到主机配置。
- [x] 实现总览明确选主机的新建流程和共享行操作。根据现有契约使用 `createProfile`、`updateProfile`、`removeProfile`、`startProfile`、`stop`、`resume`；分享复用 `src/features/ports/forwarding-command.ts`。所有动作等待真实结果，失败保留上下文并显示日志。

### P4 · 单主机配线板与收尾（PF05–PF10、PF14）

- [x] 实现可返回的父标题和可切换主机的下拉菜单。详情搜索和状态与总览隔离；切换主机时重置详情，避免旧表单向新主机提交。
- [x] 统一行布局对齐本地、中央主机节点、远端、状态和操作。连线只装饰，不遮挡指针或键盘；按真实状态绘制，保留中间态、恢复动作及错误日志。
- [x] 接入按需发现、服务筛选、已配置目标去重和 `+` 预填。详情创建锁定主机。校验真实地址、非回环绑定警告、编辑弹窗、复制失败、删除确认与禁用态。
- [ ] 使用现有主题 tokens 和 `src/i18n/en.ts`、`src/i18n/zh-CN.ts`。检查窄窗口、缩放、长名称、焦点回退、输入法与快捷键冲突；不带入演示页工具条。

## 3. 验收表

仅测试使用 B 版数据：G11（`192.0.2.11`）含 `13000 → 3000` Development API、`15432 → 5432` PostgreSQL（停止）、`16379 → 6379` Redis cache、`18080 → 8080` Admin console（错误）；G12 含 Grafana `23000 → 3000` 与 Prometheus；Web-01 含 Documentation（停止）和 Staging gateway。未标注者为运行中。另设无规则主机用于新建。

| ID | 操作 | 通过条件 |
| --- | --- | --- |
| PF01 | 从功能区进入；在详情再次点功能项 | 都显示 `Port Forwarding`，不滞留上次主机 |
| PF02 | 从 G11、G11 (1) 右键及 Hosts 菜单进入；再在无终端窗口操作 | 均为 `Port Forwarding / G11`，同一规则集，不创建 PF 行或 PTY，只有 PF 功能高亮 |
| PF03 | 修改总览搜索、排序、状态、折叠和滚动，进详情、切主机、点父标题 | 返回原视图，运行状态为最新；切换详情没有带入上台主机的搜索或错误 |
| PF04 | 初次打开、折叠 G11、按端口排序、展开全部 | 前两个有规则的主机展开；G11 共四行，折叠仍见错误；远端默认数值升序，每组独立排序 |
| PF05 | 总览搜 `192.0.2.11`、`3000`、`grafana`，组合状态再清空 | 分别命中 G11 四条、G11/G12 各一条、G12 一条；清空恢复折叠。初始计数 8/5/2/1，侧栏始终为 5，直至实际转发变化 |
| PF06 | G11 详情搜 `3000`、`MinIO`、`9100`、`Grafana` | 依次只有 G11 规则、MinIO 服务、Node exporter 服务、无匹配。服务不计规则数，非 All 不展示；清除后仍在 G11 |
| PF07 | 总览、空主机详情、发现服务分别新建，取消一次再保存 | 总览必选主机；后两者锁定当前主机，服务预填正确。取消无副作用；保存与启动互不混淆 |
| PF08 | 测试长名称、五位端口、非回环地址、编辑、分享、删除和错误 | 端点同行，连线与文字一致；复制实际地址，分享不执行；弹窗不换页，删除需确认，错误可查 Log |
| PF09 | 无 SSH 终端打开详情，手动扫描；G11 扫描中切 G12，再切回 G11 | 无自动扫描；旧结果不串页，G12 只见自己的服务，取消和失败后可重试，无遗留发现句柄 |
| PF10 | 启停、挂起、恢复，模拟事件先于快照及重复事件 | 状态、操作、数字同步且去重，过渡态不伪装停止，后台更新不改变页面 |
| PF11 | 转发期间切页、关闭一个同主机终端、停再启远端目标服务 | 关闭保护仍生效，另一 PTY 和 SFTP 路径不变；监听存活，服务恢复后新请求无需重建转发 |
| PF12 | 两个窗口打开同一主机，关闭或重载其中一个窗口 | 只按现有 owner 规则清理本窗口资源，另一窗口不受影响，不越权操作或接管租约 |
| PF13 | 加载旧 PF 目标、缺 kind 的会话、主机删除与同名重建、正常重启 | 有效目标可达，失效安全回退，旧 SSH 可读；不丢配置、不误绑、不新增自动连接 |
| PF14 | 中英文、明暗主题、窄窗口与缩放，纯键盘操作菜单及弹窗 | 焦点可见，方向键、Home/End、Enter、Esc、Tab、`/` 符合设计；外部点击不抢焦点，端口和操作可辨识 |

## 4. 执行验证与回退

实施阶段先跑定向测试，再执行全量检查。以下为回归命令；实际执行记录见第 5 节。

```sh
npm test -- --run src/app/navigation/workspace-navigation.test.ts src/app/App.test.tsx src/components/Sidebar.test.tsx src/features/ports/PortsView.test.tsx src/features/ports/port-state.test.ts src/features/ports/forwarding-command.test.ts
npm test -- --run --project=electron electron/ports/port-service.test.ts electron/ports/port-service.integration.test.ts electron/ports/forwarding-manager.test.ts
npm run typecheck
npm test -- --run
npm run build
```

逐项记录 HEAD、环境、测试或复现步骤、结果与缺口。原型截图只能证明视觉基准；真实监听、扫描与租约使用本地受控 SSH 和目标服务验证。Windows/macOS 实机与授权外部主机没有环境时单列待验收，不标通过。

如出现串主机、租约泄漏、误停或数据丢失，停止后续切换，按阶段回退页面与导航适配，保持原有主进程契约及规则存储。不得通过清空规则、批量停止转发或重新登录实现回退。本文不授权发布。

## 5. 本机实施记录

2026-12-20，Linux，Node 24.15.0。实施前后 HEAD 均为 `2b0e8e21b9bdb51072800f310bfcedce127ab01e`，基于含未提交工作的本地工程。未发布、未推送。

`npm run typecheck`、`npm run build`、`git diff --check` 通过。最终 `npm test -- --run --maxWorkers=4`：104 个测试文件、1266 项通过，1 项按默认设置跳过（下方单独运行）。前一次全量测试中 `agent-mfa.integration.test.ts` 在创建测试服务器时出现一次 `Malformed OpenSSH private key`，单独重跑 4/4 通过，再跑全量通过，未修改该测试或登录实现。

| 范围 | 证据与边界 |
| --- | --- |
| PF01–03、PF13 | `App.test.tsx`、`workspace-navigation.test.ts`、`workspace-snapshot.test.ts`、`Sidebar.test.tsx`：三入口、旧启动请求、旧 PF 行和缺 kind 的 SSH、菜单作用对象与选择回退。保留规则文件格式，读取旧选中 PF 为目标，不写回 PF 行，不从旧快照自动认证。 |
| PF04–08、PF10 | `PortsView.test.tsx`：三组八条规则、空主机、失联主机、数值排序、筛选前后展开状态、滚动、计数、发现服务、编辑、分享、确认删除、操作日志、挂起和过渡态。操作按 profileId 防重，页面切换不丢进行中的状态。 |
| PF09、PF11–12 | `usePortDiscovery` 按导航分配发现 ID，延迟打开和过期扫描有回归用例。`forwarding-manager.test.ts`、`register.test.ts` 与 Linux Electron 脚本覆盖租约隔离。额外修复：从窗口删除规则前校验当前 owner 及待启动/运行中实例的归属，防止误停另一窗口，保留应用级主机清理。 |
| PF14 | 浏览器运行正式渲染器配合预览数据。总览在 608、650、790、860、869、1000、1032、1120、1360px 宽度下无横向溢出；检查折叠、四条映射、浅色/深色、中文 125% CSS 缩放、菜单、Esc 焦点恢复与 `/`。无头 Chromium 的中文截图临时使用本机 Noto Sans CJK SC，未将字体加入应用。Windows/macOS 原生缩放、输入法、读屏、外部主机未验。 |

实施差异：`listOverview` 已由主进程按窗口合并配置与实例，详情直接按 hostId 筛这份快照。`list` 只补充不带 profileId 的运行实例计数。事件触发重新读取，修订号淘汰迟到响应；没有为详情另订阅或合并 `listForHost`，后者在 Electron 验证中独立核对实际端点。原有 `port-state.ts` 继续服务旧路径，无新增公共 IPC。

`node scripts/verify-openssh-local.mjs --electron` 使用隔离的回环 OpenSSH 和 HTTP 服务。先在无终端时从 Hosts 打开详情、手动扫描到测试服务并断言零会话，再从 SSH 右键进入、扫描、点击 `+`、保存并启动。验证本机访问、离开详情、关闭一个 PTY、另一个 PTY 与 SFTP 状态保留、异窗删除被拒及冷启动无监听。OpenSSH 用例另测目标服务停启。增强脚本首次执行在第二窗口等待终端时应用退出，随后连续三次通过，追加无终端扫描后再通过；未定位初次退出原因，保留观察。

`ROCKER_SOAK=1 ROCKER_SOAK_DURATION_MS=90000 npm test -- --run electron/ssh/terminal-soak.test.ts`：312 次重连，0 失败，资源回到基线。短时样本没有 RSS 比率，不等同于默认 30 分钟验收。
