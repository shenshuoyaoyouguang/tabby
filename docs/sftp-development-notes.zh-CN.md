# SFTP、ZMODEM 与终端目录联动开发笔记

> 调研基线：当前工作区源码（2026-12-21）。本文记录实现入口、组件边界和已知限制，供后续开发与测试定位；不是接口稳定性承诺。代码变更后请以源码为准，并更新本文。

## 结论摘要

- 内置 SFTP 文件面板位于 SSH 插件中，复用已认证的 `SSHSession` 底层 SSH 连接，并在该连接上打开 SFTP channel。
- SFTP 面板打开时会尝试用当前 SSH shell 报告的 cwd 初始化路径；打开后不持续订阅 cwd 变化，终端 `cd` 与面板浏览路径不会自动保持同步。
- `rz`/`sz` 已由终端 middleware 中的 ZMODEM 实现支持，数据通过交互终端/SSH shell 通道传输；它与 SFTP API、文件面板是独立通道。
- 图形化拖放应优先扩展 SFTP；保留 ZMODEM 作为用户在 shell 中使用 `rz`/`sz` 时的协议实现。两者可以共享 SSH 连接，但不应混淆协议与生命周期。

## 代码地图

| 关注点 | 入口 |
| --- | --- |
| SSH 标签内的 SFTP 入口与面板挂载 | `tabby-ssh/src/components/sshTab.component.pug:28-48` |
| SSH 标签的面板状态、初始路径 | `tabby-ssh/src/components/sshTab.component.ts:27-30,232-237` |
| SFTP 菜单命令/快捷键入口 | `tabby-ssh/src/commands.ts:19-39` |
| 面板浏览状态、目录列表、过滤和导航 | `tabby-ssh/src/components/sftpPanel.component.ts:19-103` |
| 面板 UI（浏览、刷新、筛选、创建目录、上传等） | `tabby-ssh/src/components/sftpPanel.component.pug:19-39,65-89` |
| SSH session 创建/复用 SFTP channel | `tabby-ssh/src/session/ssh.ts:373-381` |
| SFTP 文件类型和协议封装 | `tabby-ssh/src/session/sftp.ts:12-20,49-189` |
| 上传/下载面板操作 | `tabby-ssh/src/components/sftpPanel.component.ts:219-323` |
| 覆盖上传发布、临时文件和恢复策略 | `tabby-ssh/src/session/sftpPublish.ts:10-62` |
| 核心右键菜单（创建目录、下载、删除） | `tabby-ssh/src/sftpContextMenu.ts:21-107` |
| Electron 专属 SFTP 菜单（复制路径、本地编辑后回传等） | `tabby-electron/src/sftpContextMenu.ts:19-78` |
| ZMODEM 协议检测和终端数据桥 | `tabby-terminal/src/features/zmodem.ts:41-129` |
| ZMODEM 接收/发送文件 | `tabby-terminal/src/features/zmodem.ts:139-175,195-317` |
| ZMODEM decorator 注册 | `tabby-terminal/src/index.ts:55`、`tabby-terminal/src/features/zmodem.ts:328-343` |
| Shell channel 写入队列 | `tabby-ssh/src/session/shell.ts:108-118` |
| SFTP 上传发布测试 | `tabby-ssh/test/sftpPublish.test.ts:9-125` |

## 连接和对象边界

`SSHSession` 持有底层 russh client、profile 和可选的 SFTP client。SSH shell 使用 `SSHShellSession` 包装该连接并拥有交互 shell channel；SFTP 面板接收 `SSHSession` 并建立/复用 SFTP subsystem（`ssh.ts:373-381`）。因此：

1. 终端 shell channel 与 SFTP channel 是同一 SSH 连接上的不同 channel。
2. SFTP 面板可以复用已认证 SSH 连接，但不要将 `SSHShellSession` 当作 SFTP client，也不要把 ZMODEM 数据交给 SFTP API。
3. `openSFTP()` 复用底层 SFTP client，但每次返回的 `SFTPSession` wrapper 不一定是同一对象。
4. 当前 SSH 引用计数主要由 shell 生命周期驱动；SFTP wrapper 本身没有调用 `SSHSession.ref()/unref()`。修改连接销毁行为时，要覆盖面板仍打开、shell 关闭和跨标签复用等场景。

相关代码：`tabby-ssh/src/session/ssh.ts:100-137,373-381,880-900,990-999`、`tabby-ssh/src/session/shell.ts:12-30,33-41,125-137`、`tabby-ssh/src/components/sftpPanel.component.ts:20-27,42-50`。

## 当前 cwd 联动行为

### cwd 的来源

- `BaseSession` 持有 OSC processor 报告的最新 cwd，并提供 `supportsWorkingDirectory()` / `getWorkingDirectory()` 查询接口；目前是查询能力，不是供面板订阅的 cwd 变化流：`tabby-terminal/src/session.ts:14-23,34-38,123-129`。
- 本地 PTY 可以读取进程 cwd，另有启动 cwd 回退和 Windows 输出路径猜测：`tabby-local/src/session.ts:101-140,227-269`。
- SSH shell 依赖远端 shell 报告 cwd；没有报告时返回空：`tabby-ssh/src/session/shell.ts:152-158`。
- OSC processor 当前消费的 code 集合是 `9, 52, 99, 777, 1337`，从 OSC 1337 `CurrentDir=` 产生 cwd 报告；未接入 OSC 7：`tabby-terminal/src/middleware/oscProcessing.ts:16-17,229-253`。

### 面板目前如何定位

打开 SFTP 时，SSH 标签调用 shell 的 `getWorkingDirectory()`；有结果则将该标签的 `sftpPath` 设置为 cwd，否则沿用已保存路径：`tabby-ssh/src/components/sshTab.component.ts:232-237`。面板之后按自己的 path 浏览，源码没有订阅 cwd 更新或反向执行 shell `cd`：`tabby-ssh/src/components/sftpPanel.component.ts:42-50,53-104`。

每个 SSH 标签有自己的面板显隐和路径状态。SSH multiplexer 可复用底层 SSH 连接，但每个标签仍有自己的 shell session/cwd；不要因连接复用就假设不同标签的 cwd 相同：`tabby-ssh/src/services/sshMultiplexer.service.ts:7-59`、`tabby-ssh/src/components/sshTab.component.ts:158-169`。

终端标签跨窗口 handoff 可代理 `getWorkingDirectory()`，但当前未将 SFTP 路径或跟随状态作为 SFTP 状态同步：`tabby-core/src/services/tabHandoff.ts:32-40,66-80,116-148`、`tabby-terminal/src/api/detachedSession.ts:114-132`。

## SFTP 能力和已知边界

- 会话层封装目录读取、`stat`、符号链接、`mkdir/rmdir`、`rename`、`unlink` 和 `chmod` 等 API（`tabby-ssh/src/session/sftp.ts:49-116`）。
- 核心 UI 尚无远端 rename/chmod 的用户入口；底层 API 已有不代表界面已支持。
- 上传/下载实现包含文件/目录路径；上传覆盖策略在 `sftpPublish.ts` 中处理。上传期间浏览路径变化时，组件会保存发起目录并避免刷新到错误目录，改动这部分时应保留该并发行为（`sftpPanel.component.ts:230-255`）。
- Electron 菜单能力不是 Web 能力的保证。Web 平台单文件 input/download 可用，但目录上传为空实现、目录下载不支持：`tabby-web/src/platform.ts:111-143`；平台抽象见 `tabby-core/src/api/platform.ts:141-161`。
- 目前 SFTP 专项测试集中于上传发布策略，未见面板、递归传输或删除流程的直接测试。
- 已发现删除流程边界值得复核：`tabby-ssh/src/components/sftpDeleteModal.component.ts:32-46` 中 `unlink` 未 await，且取消递归删除后仍会尝试 `rmdir`。触及删除逻辑时先补测试，再修复并验证取消、部分成功和错误报告语义。

## ZMODEM（`rz` / `sz`）边界

`tabby-terminal/src/features/zmodem.ts` 中的 middleware/decorator 自动监视终端会话数据流，检测 ZMODEM 后弹出确认；用户拒绝时 abort。远端 `sz` 对应本地接收（`zmodem.ts:139-175,195-264`），本地文件发送给远端 `rz`（`140-149,266-317`）；传输可取消。它使用 `zmodem.js`，当前未发现专属设置开关或 ZMODEM 协议测试。

ZMODEM 走 PTY/SSH shell 字节流，不经过 SFTP channel，也没有直接 SFTP 面板适配。shell 写入队列对 ZMODEM 发送的完整性很重要，特别是大文件场景（`tabby-ssh/src/session/shell.ts:108-118`）。未来若给图形界面加传输入口，推荐让它调用 SFTP API；不要用解析终端文本或模拟 `rz`/`sz` 命令代替图形文件传输。

## 建议的迭代顺序

### 1. 先明确 cwd 同步语义

- 增加可订阅的 cwd 变化接口，并决定是否接入 OSC 7；保留 OSC 1337 行为。
- 默认保持打开 SFTP 时定位一次，新增显式“跟随终端目录”模式，避免静默覆盖用户手动导航。
- 定义手动导航、标签切换、cwd 未知、面板重开、跨窗口 handoff 时的优先级。
- 若需要从面板反向更改 shell cwd，优先做显式“在终端进入此处”动作，并针对 shell 类型安全引用路径；不要静默注入命令。

### 2. 扩展图形化拖拽

- 远端文件列表可作为 drop target，使用 SFTP 上传；下载到本地使用平台 `FileUpload`/`FileDownload` 抽象。
- 明确目录递归、覆盖/重命名、冲突、进度、取消、重试、断连恢复及大文件队列语义。
- 分别定义 Electron 与 Web 的能力降级，不要在 Web 对不支持的目录传输表现为无响应。

### 3. 补强现有管理能力和测试

- 考虑为已存在的 rename/chmod API 增加核心 UI。
- 为 cwd parser、SFTP 面板联动、删除取消、递归传输和跨窗口 handoff 增加专项测试。
- 保持 SFTP 上传发布的原子替换/失败恢复测试；为 ZMODEM 添加检测、拒绝、取消、断连和大文件测试。

## 回归测试建议

- OSC 1337 `CurrentDir=`、OSC 7、BEL/ST 终止与分块输入；未知 OSC 是否仍正常传给终端。
- SSH cwd 未上报时支持状态和查询结果；收到新报告后能拿到最新值。
- 面板打开时采用对应 SSH 标签 cwd；切换标签不串 path；跟随启用时更新、关闭或手动导航后不意外覆盖。
- 上传时切换面板目录，完成后只刷新上传来源目录。
- 跨窗口后 `getWorkingDirectory()` 代理正常，SFTP path/跟随选项按明确定义处理。
- 拖拽文件和目录、覆盖冲突、取消、部分失败、连接断开，以及 Electron/Web 能力差异。
- ZMODEM 检测确认/拒绝、`rz` 上传、`sz` 下载、取消和大文件写队列。

## 验证状态

本文源自只读代码调查；整理时未运行测试、未修改实现。上列待办和缺口是后续开发建议/代码复核点，不应视为已修复或测试通过。
