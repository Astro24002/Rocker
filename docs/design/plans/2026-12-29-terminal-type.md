# 内置与系统终端字体实施计划

按[已确认设计](../specs/2026-12-29-terminal-type.md)实施。

1. 用回归用例约束主进程、渲染层与预览的默认值、旧值保留、系统缺字与内置分组。保持 `terminalFont` 字符串，以独立的 Rocker 字体族区分同名本机字体，无新 IPC。
2. 引入原型中两款未修改字体与两份 OFL。检查离线构建产物包含字体和许可。仅检测已知候选和当前选择，不上传字体信息。
3. 复用设置更新及 xterm 控制器。字体加载完成再应用并重新拟合；失败回退，忽略过期的加载结果。校验切换时输出不丢、会话不重连。
4. 验证中英文及窄窗口、键盘、字号边界和同名字体；运行四项检查、完整验证、本机 Electron 回环。Windows 与 macOS 原生栅格和高分屏单独验收。同步中英文说明、架构和待发布材料。
5. 回退时一并还原资源、默认值、选择器与渲染适配。旧版不认识内置族时会落到系统等宽，可在旧设置重选；不改历史配置文件格式。

## 来源与验收

- 资源来自 JetBrains/JetBrainsMono `v2.304` 的 `fonts/webfonts/JetBrainsMono-{Regular,Bold}.woff2` 与 google/fonts 的 `ofl/cascadiamono/CascadiaMono[wght].ttf`，保留原文件内容及各自 SIL OFL 1.1 许可。Cascadia 为可变字重。未分发 Consolas。
- 基线 `e4d8a6a` 默认值、同名字体分组及过期加载测试均先失败。实现后定向测试通过，构建检查三份字体及两份许可。Linux Electron + 本机 OpenSSH 依次切换默认、Cascadia、系统等宽与默认，同一终端保留原输出，普通与备用缓冲行高一致。
- Chromium 中英文 780/1160 px 键盘切换通过。最初无头浏览器未识别本机中文字体，样例显示方框；隔离字体缓存后检查实际字形来源为 JetBrains Mono 与本机 Noto Sans CJK SC。Windows/macOS、硬件 WebGL 及外部主机未验。
- `npm run verify` 通过，1550 项通过、独立长测跳过 1 项，12 个历史版本存储往返通过；`npm run check:sync -- v0.8.1` 通过。构建产物经 Chromium 软件 WebGL 1×/2× 切换内置字体后保留输出，Forest 非绿色描边为 0.32/0.64 设备像素，绿色未加厚。
