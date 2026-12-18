# 数据备份与恢复

OmnisAgent 4.0.1 提供本地离线备份、校验和恢复工具。备份目录包含 `manifest.json` 和完整的 `data/` 树。清单记录每个文件的大小和 SHA-256，并列出通过 SQLite `PRAGMA integrity_check` 检查的数据库。

备份范围是应用数据目录，不包含指向目录外部的项目工作区。备份含私人会话、工作区、配对令牌、模型设置和应用管理的资料文件；它不加密也不签名，请放在可信且受访问控制的位置。命令行只输出操作、文件数和字节数，不输出文件内容或凭据。

## 备份前

创建快照前先完全停止 OmnisAgent 及任何使用该数据目录的后台服务。桌面版若启用了关闭到托盘，关闭主窗口不会退出；请选择托盘菜单中的“退出”或在“设置 → Windows 桌面行为”中明确退出。网页模式可在启动窗口按 Ctrl+C，或从源码运行 `scripts/stop.ps1`。备份时工具会取得 `daemon.lock`，拒绝仍被服务占用或有恢复锁的数据目录。确认服务已退出后再检查遗留锁；不要在应用运行时手动删除锁。

Windows 默认数据目录为 `%LOCALAPPDATA%\OmnisAgent`。设置 `OMNIS_DATA_DIR` 时，备份启动器使用该自定义路径。备份目的地必须是尚不存在的新目录，父目录必须已存在，且备份目录不能与数据目录重叠。工具也会拒绝符号链接、junction、硬链接和不支持的文件系统条目。

## 使用已打包的 Windows 版本

4.0.1 网页包和桌面包都附带 `Backup-Data.cmd`、`Verify-Data-Backup.cmd`、`Restore-Data.cmd` 与 `OmnisAgent-Data.mjs`。命令文件名称在不同版本间保持不变。请在已解压的包目录运行。网页包要求系统 Node.js 22.13 或更新版本；桌面包调用随包提供的 Electron Node 运行时。

在停止旧版服务后，先为当前数据目录制作备份并校验：

```powershell
& .\Backup-Data.cmd 'D:\OmnisBackups\before-upgrade'
& .\Verify-Data-Backup.cmd 'D:\OmnisBackups\before-upgrade'
```

恢复到一个新目录：

```powershell
& .\Restore-Data.cmd 'D:\OmnisBackups\before-upgrade' 'D:\OmnisRestore\OmnisAgent'
```

恢复会拒绝覆盖已有目录。要让服务使用恢复的数据，在启动前设置 `OMNIS_DATA_DIR`：

```powershell
$env:OMNIS_DATA_DIR = 'D:\OmnisRestore\OmnisAgent'
```

## 使用源码命令

在仓库根目录使用 Node.js 22.13 或更新版本。省略 `--data-dir` 时，备份命令采用 `OMNIS_DATA_DIR` 或 Windows 默认数据目录。

```powershell
npm run backup:create -- --data-dir "$env:LOCALAPPDATA\OmnisAgent" --output 'D:\OmnisBackups\before-upgrade'
npm run backup:verify -- --backup 'D:\OmnisBackups\before-upgrade'
npm run backup:restore -- --backup 'D:\OmnisBackups\before-upgrade' --target 'D:\OmnisRestore\OmnisAgent'
```

`--data-dir` 仅用于指定备份来源。备份输出、恢复目标都必须是新目录；父目录须已存在，恢复目标不能与备份目录重叠。

## 工作区路径与目录搬迁

备份会复制数据目录中的所有文件，包括 OmnisAgent 管理的 `workspaces/`、资料库文件和 `vault/`、`trash/` 中的应用资料。恢复到不同的数据目录时，工具会把 SQLite 中指向旧数据目录内、且能对应到本次备份内容的应用管理工作区和资料文件路径改为恢复目录下的新路径。

已有项目工作区若位于数据目录之外，其文件内容不会进入该备份；恢复只保留数据库中的原绝对路径，不会改写或搬动它。若要继续使用这些项目，请单独备份其目录，并在恢复后让它们仍可从原路径访问。恢复到新数据目录不会自动搬迁外部项目。

## 离线校验与 SQLite WAL

备份时，工具先将数据目录复制到暂存快照，再对暂存副本计算清单并检查 SQLite。`Verify-Data-Backup.cmd` 会重新核对 SHA-256 与 SQLite 完整性；`PRAGMA integrity_check` 只证明 SQLite 结构完整，不代替应用层数据检查。

校验使用离线临时副本。对每个 SQLite 数据库，工具还会复制备份中存在的 `-wal`、`-shm`、`-journal` 侧车文件，再以只读方式运行检查。这样可在应用未运行时核对 WAL 中尚未合并到主数据库文件的数据；临时副本会在校验后删除，源数据目录、备份内容和恢复目录不会因校验被写入侧车文件。备份和恢复发布前也会检查 SQLite。

## 恢复与回退

先校验将要使用的备份，再恢复到一个新目录。确认工作区、会话、设置和资料均符合预期后，在下一次启动前切换 `OMNIS_DATA_DIR`。不要同时让新旧服务使用同一数据目录，也不要在确认恢复数据可用前删除旧目录。恢复本身不覆盖、合并或移动任何已有目录；出错时不会发布部分恢复结果。

Windows 模型密钥受当前用户凭据保护。将数据恢复到其他 Windows 用户后，可能无法解密原密钥；请在设置中重新录入并验证。配对令牌也应按凭据管理。
