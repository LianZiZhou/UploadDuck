# 安装

[English](../installation.md)

目前还没有正式发布的版本。在此之前，请[自行构建安装包](building.md)；下文的文件名就是构建所生成的文件名。`<version>` 代表版本号，例如 `1.2.0`。

## Windows

需要 Windows 10 或更高版本，x64 或 Arm64。

| 文件 | 用途 |
| --- | --- |
| `UploadDuck-Setup-<version>-<arch>.exe` | 安装程序，会询问是只为您安装还是为所有用户安装。 |
| `UploadDuck-Portable-<version>-<arch>.exe` | 无需安装，直接运行。 |
| `UploadDuck-<version>-win-<arch>.zip` | 解压到您选择的文件夹。 |

未签名的安装包会引起“未知发布者”警告（SmartScreen）。继续之前，请将文件的 SHA-256 校验和与发布页中的 `SHA256SUMS.txt` 比较。

## macOS

打开 `UploadDuck-<version>-mac-<arch>.dmg`，把 UploadDuck 拖到“应用程序”文件夹。`arm64` 适用于 Apple 芯片的 Mac，`x64` 适用于 Intel 处理器的 Mac。

第一次打开未经 Apple 公证的应用时，macOS 会阻止它。如果发布说明写明该版本未经公证，而您信任它，可以在**系统设置 > 隐私与安全性**中允许打开。

## Linux

| 文件 | 用途 |
| --- | --- |
| `uploadduck_<version>_<arch>.deb` | Debian、Ubuntu 等：`sudo apt install ./<文件>` |
| `uploadduck-<version>.<arch>.rpm` | Fedora、openSUSE 等：`sudo dnf install ./<文件>` |
| `UploadDuck-<version>.AppImage` | 无需安装，执行 `chmod +x <文件>` 后即可运行 |
| `uploadduck-<version>.tar.gz` | 解压到您选择的文件夹 |

密码保存在桌面环境的密钥环中（*Secret Service*：GNOME Keyring、KWallet 或 KeePassXC）。没有密钥环时，UploadDuck 退出后就会忘记密码。

## 命令行客户端

每个安装包都包含 `uduck`。deb 和 rpm 包会把它安装为 `/usr/bin/uduck`。其他情况下，请把它所在的文件夹加入 `PATH`，或者创建链接：

- Windows：程序文件夹的 `resources\bin` 中有 `uduck.exe`。
- macOS：`sudo ln -s /Applications/UploadDuck.app/Contents/Resources/bin/uduck /usr/local/bin/uduck`
- Linux（解压的归档）：`resources/bin/uduck`

参见[命令行](cli.md)。

## 更新

UploadDuck 每天在 [GitHub 的发布页](https://github.com/LianZiZhou/UploadDuck/releases)上查找一次新版本，找到后会通知您。在您确认之前不会下载任何内容。**帮助 > 检查更新**（Help > Check for Update）会立即查找。在**编辑 > 首选项 > 更新**（Edit > Preferences > Update）中可以关闭每天的检查，也可以选择测试版本。

| 安装包 | 有新版本时 |
| --- | --- |
| Windows 安装程序、AppImage、deb、rpm | **安装并重新启动**会下载并安装新版本。 |
| 便携版、`.zip`、`.tar.gz` | **下载**会打开该版本的发布页，请自行替换文件。 |
| macOS | 如果应用使用 Apple 的证书签名，与安装程序相同；否则为**下载**。 |

检查时不会发送有关您或您的服务器的任何信息。与所有请求一样，GitHub 能看到您的 IP 地址。

## 文件与文件夹

| | Windows | macOS | Linux |
| --- | --- | --- | --- |
| 设置、书签、连接配置文件 | `%APPDATA%\UploadDuck` | `~/Library/Application Support/UploadDuck` | `~/.config/uploadduck` |
| 日志文件 | `%APPDATA%\UploadDuck\Logs` | `~/Library/Logs/UploadDuck` | `~/.local/state/uploadduck/logs` |

在 Linux 上，如果设置了 `XDG_CONFIG_HOME` 和 `XDG_STATE_HOME`，则使用它们。环境变量 `UPLOADDUCK_HOME` 可以把全部内容放到您指定的一个文件夹中，例如 U 盘。密码始终保存在操作系统的凭据存储中。

如果应用程序因本机代码出错而崩溃，它会在日志文件夹的 `Crashes` 子文件夹中保留一份报告。启动时，它只保留最新的三份报告，并删除超过 30 天的报告。报告绝不会上传。**报告包含部分内存内容，可能含有密码**，转交他人之前请务必谨慎。`uduck` 不会生成这类报告。

设置所在的文件夹包含 `preferences.json`，以及 `Bookmarks`、`History` 和 `Profiles`，每个条目对应一个文件。要换到另一台电脑，请在 UploadDuck 没有运行时复制该文件夹，然后重新输入密码。

卸载时会保留这个文件夹。如果不再需要，请自行删除。
