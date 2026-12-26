<img src="build/icon.png" width="72" alt="">

# Rocker

Rocker 是一款本地优先的 Windows 和 macOS 桌面 SSH 客户端。你可以在同一台主机上打开多个独立终端，从当前目录进入 SFTP 复制文件，切换页面时也能保持端口转发运行。

[English](README.md) · **简体中文** · [文档中心](docs/README.md) · [产品路线](docs/product-roadmap.md) · [开发规范](CONTRIBUTING.md)

## 下载安装

从 [GitHub Releases 下载 Rocker v0.8.1](https://github.com/Astro24002/Rocker/releases/tag/v0.8.1)。根据系统和处理器选择文件名以对应后缀结尾的安装包。使用发行版无需安装 Node.js。

| 系统 | Intel / AMD x64 | Apple 芯片 / Windows on Arm |
| --- | --- | --- |
| Windows | `x64.exe` | `arm64.exe` |
| macOS | `x64.dmg` 或 `x64.zip` | `arm64.dmg` 或 `arm64.zip` |

macOS 包未使用 Developer ID 签名。该版本的双平台实机安装、升级回退和外部主机测试仍待补验。升级前请阅读[发布说明与已知限制](docs/releases/v0.8.1-notes.md)。

## 第一次连接

默认界面为英文。需要中文时，打开 **Settings → Interface language**，选择简体中文。

1. 在「主机」选择「添加主机」，填写主机名称、地址、SSH 端口和用户名。
2. 选择「密码」或「私钥文件」，填写认证信息，点击「保存主机」。
3. 双击主机卡片。首次连接时，通过可信渠道向管理员核对主机密钥指纹，确认一致后再接受。指纹意外变化时，先暂停连接并核实原因。

| 想做什么 | 怎么操作 |
| --- | --- |
| 再开一个终端 | 再次双击同一张主机卡片。每个终端有独立的输出和工作目录。 |
| 复制文件或目录 | 从功能区进入 SFTP，或从终端打开 SFTP。后者首次打开时优先定位终端所在目录，无法识别时回到远端用户的家目录。 |
| 开启本地端口转发 | 在主机卡片菜单中选择「打开转发」。离开页面后监听仍在运行，需要释放本地端口时请手动停止规则。 |
| 查看连接记录 | 在「历史记录」按类型和状态筛选。已信任的主机密钥位于「设置 → 信任」。 |

退出应用会结束运行中的会话和转发，下次启动不会自动恢复这些连接。

## 主干中的 Hosts（尚未发布）

在「主机」粘贴单行命令，例如 `ssh deploy@node.example -p 2222`。连接按钮亮绿只代表格式有效，按回车才发起登录。新主机仅在首次终端打开成功后保存，连接失败记录到 History；手动配置仍可离线保存。

点铅笔进入编辑，在预览卡片上改名，在弹窗右上角收藏。私钥优先于单独保存的密码；用户同意后才尝试一次已存密码，重新输入的密码在登录成功后更新。初始目录是可选绝对路径，只作用于受支持的新 Unix 终端。分享配置模板前也请检查该路径。

## 本地数据与升级

主机配置、设置、信任记录和历史保存在当前系统用户的数据目录。保存的凭据由所选保护方式管理。Rocker 记录私钥文件路径，请单独保管原始私钥。

- Windows：`%APPDATA%\Rocker`
- macOS：`~/Library/Application Support/Rocker`

导出的配置模板是明文文件，可能包含主机地址、用户名、备注和本地私钥路径，不包含私钥文件本身。分享模板前请检查这些字段。

升级前先退出应用并备份数据目录，妥善保管备份。旧版本可能丢弃新字段，回退时请使用升级前的备份。报告问题前可查阅[已知问题](docs/maintenance/2026-12-22-legacy-audit.md)，按[缺陷模板](.github/ISSUE_TEMPLATE/bug.md)提供脱敏信息。

## 参与开发

**代码、文档、测试、发布记录四者同步演进。** 每次新会话先读 [AGENTS.md](AGENTS.md)，按[四项检查规则](docs/maintenance/change-policy.md)交付，运行 `npm run check:sync` 核对实际差异。

每次产品 UI 调整先用浏览器提供可交互原型；你确认后再写设计说明和实施计划，通过核对之后才改正式页面。开发期说明见 [UI 先行流程](docs/design/README.md#ui-变更先行流程)。

使用 Node.js 24.x（至少 24.15）、npm 10+ 及包含历史标签的完整仓库。日常功能和常规修复直接在 `main` 开发，验证后提交、推送并检查 CI，无需 PR。大型重构、实验或并行工作可使用临时分支。从验证通过的主干提交切出 `release/vX.Y.Z`。版本修复从对应发布分支切出，再同步回主干。复现发行版问题时请使用对应版本标签。

开发版可能与安装版共用数据目录。建议使用独立的系统测试账户运行以下命令。

```bash
npm ci
npm run dev
```

运行 `npm run verify` 检查四项同步、类型、测试、构建和历史存储兼容性。打包和发布是独立步骤，详见[代码与目录规范](CONTRIBUTING.md)、[架构说明](docs/architecture.md)、[设计索引](docs/design/README.md)与[发布手册](docs/maintenance/release-process.md)。
