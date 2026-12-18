# OmnisAgent

面向 Windows 的个人 AI 工作台。在同一处进行多模型对话、管理项目资料和长期记忆、安排定时任务，也可以在对话中查看子任务的进度和结果。

**[下载桌面版与 Web 版](https://github.com/syw316060197-creator/omnis-agent/releases)** · [查看 4.0.2 交互预览版](https://github.com/syw316060197-creator/omnis-agent/releases/tag/v4.0.2-interaction-preview)

## 第一次使用

1. 在 Releases 中展开 **Assets**，下载文件名以 `win32-x64.zip` 结尾的 Windows 64 位桌面包。
2. 完整解压并双击 `Start-Preview.cmd`。预览启动器会单独保存数据，首次打开时请在「设置 → 模型」添加连接。
3. 在模型框右侧获取列表，选择模型，点「测试连接」后保存。回到对话即可发送消息。更多操作见侧栏的「使用指南」。

如需浏览器访问，请下载 `web.zip` 包。在安装了 Node.js 22.13 或更高版本的 Windows 电脑上解压后运行 `Start-Web.cmd`。Web 版默认使用常规数据目录，已有数据请先备份。

## 从源码运行

[浏览源码](src) · [下载 4.0.2 预览版完整源码](https://github.com/syw316060197-creator/omnis-agent/releases/download/v4.0.2-interaction-preview/OmnisAgent-4.0.2-interaction-preview-source.zip)

在 Windows 上安装 Node.js 22.13 或更新版本，并确保系统自带的 .NET Framework 4.x C# 编译器可用。打开 PowerShell，进入包含 `package.json` 的目录。首次安装依赖时需要联网下载 Electron。

```powershell
npm ci
npm run build
npm run desktop
```

仅需 Web 版时，构建完成后运行 `npm start`，在浏览器中打开 `http://127.0.0.1:4318`。首次连接时输入本机数据目录下 `access-token` 文件中的配对令牌。默认数据目录是 `%LOCALAPPDATA%\OmnisAgent`。开发时可以在启动前通过环境变量 `OMNIS_DATA_DIR` 指定单独的目录。配置示例见 [.env.example](.env.example)，应用不会自动读取该文件。

| 操作 | 命令 |
| --- | --- |
| 检查类型 | `npm run typecheck` |
| 运行测试 | `npm test` |
| 构建后打包 Windows 桌面版 | `npm run package:desktop` |
| 构建后打包 Web 版 | `npm run package:web` |

## 项目结构

- [src/ui](src/ui) 包含 Vue 界面和交互逻辑。
- [src/server](src/server) 负责任务调度、模型连接、记忆和数据存储。
- [src/desktop](src/desktop) 提供 Electron 桌面窗口和后台服务管理。
- [src/shared](src/shared) 定义各模块共享的类型和数据结构。
- [scripts](scripts) 包含打包、启动和备份脚本。[tests](tests) 包含测试用例。

[接口文档](docs/api-contract.md) · [能力演进](docs/evolution-contract.md) · [数据备份和恢复](docs/data-backup.md)
