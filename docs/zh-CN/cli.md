# 命令行

[English](../cli.md)

`uduck` 可以在脚本和终端中传输和管理文件。它与桌面应用共用首选项、书签、连接配置文件、已知主机和保存的密码。它的位置参见[安装](installation.md#命令行客户端)。`uduck --help` 列出所有选项、协议和退出代码。

```sh
uduck --list sftp://user@example.net/~/
uduck --upload sftp://user@example.net/~/backup/ report.pdf
uduck --download sftp://user@example.net/~/backup/report.pdf ~/Downloads/
```

## 命令

| 命令 | |
| --- | --- |
| `-l`, `--list <url>` | 列出远程文件夹 |
| `-L`, `--longlist <url>` | 列出时包含权限、大小和修改日期 |
| `-d`, `--download <url> [<file or folder>]` | 下载，默认下载到当前文件夹 |
| `--upload <url> <file or folder>...` | 上传文件和文件夹 |
| `--synchronize <url> <folder>` | 同步远程文件夹和本地文件夹 |
| `-c`, `--copy <url> <url>` | 在同一服务器上或两台服务器之间复制 |
| `--move <url> <url>` | 在同一服务器上重命名或移动 |
| `-D`, `--delete <url>` | 删除文件，或删除文件夹及其内容 |
| `--mkdir <url>` | 创建文件夹 |
| `--touch <url>` | 创建空文件 |
| `--edit <url>` | 用本地应用编辑文件，每次保存后上传 |
| `--purge <url>` | 使内容分发网络中的文件失效 |

使用 `--copy` 和 `--move` 时，目标要包含文件名。

## 地址

- `sftp://user@example.net/folder/file`：服务器由您指定的协议。
- `s3:/bucket/folder/file`、`dropbox:/folder/file`：服务器固定的服务，一个斜杠就够了。
- 以 `/` 结尾的路径表示文件夹。`/~/` 是用户在服务器上的主文件夹。
- `--download` 和 `--delete` 接受远程名称中的通配符 `*` 和 `?`。请给地址加上引号，以免被 shell 展开。如果 `*` 或 `?` 是名称的一部分，请写作 `%2A` 和 `%3F`。
- 源文件夹以 `/` 结尾时表示它的内容，不带 `/` 时表示文件夹本身。

如果该服务器和用户已有书签，则使用书签中的设置，例如私钥。

## 选项

| 选项 | |
| --- | --- |
| `-e`, `--existing <action>` | 如何处理目标处已存在的文件，见下文 |
| `-u`, `--username <name>` | 地址中没有用户名时使用的用户名或访问密钥，`anonymous` 表示匿名 |
| `-p`, `--password <password>` | 密码或机密密钥。**这台电脑的其他用户可以看到它。** |
| `--password-stdin` | 从标准输入读取密码 |
| `-i`, `--identity <file>` | SFTP 的私钥，或客户端证书 |
| `--profile <file>` | 使用未安装的连接配置文件 |
| `--vault <path>` | 解锁此远程文件夹中的 Cryptomator 保险库 |
| `--region <region>` | 存储服务的区域 |
| `--application <path>` | `--edit` 使用的编辑器 |
| `--parallel [<connections>]` | 传输使用的连接数 |
| `--throttle <bytes>` | 限制带宽，单位为字节每秒 |
| `-r`, `--retry [<count>]` | 重试因网络原因失败的请求 |
| `--nokeychain` | 既不保存密码，也不使用已保存的密码 |
| `-y`, `--assumeyes` | 对所有问题回答“是”，但绝不接受已改变的主机密钥 |
| `-q`, `--quiet` | 不显示进度信息 |
| `-v`, `--verbose` | 输出协议通信记录 |
| `--debug` | 输出程序正在执行的操作。环境变量 `logging` 可设为 `debug`、`info`、`warn` 或 `error`，以选择其他级别 |
| `-V`, `--version` | 输出版本 |
| `-h`, `--help` | 输出帮助 |

`--existing` 的操作：

| 操作 | |
| --- | --- |
| `overwrite` | 替换已有文件。本机上的旧文件不会移到回收站 |
| `resume` | 续传较小的已有文件，跳过大小相同的文件 |
| `rename` | 在传输的文件名中加入日期 |
| `rename-existing` | 在已有文件的名称中加入日期 |
| `compare` | 只替换较旧且内容不同的文件 |
| `skip` | 保留已有文件 |
| `cancel` | 只要有文件已存在，就不传输任何内容 |

使用 `--synchronize` 时，可用的操作是 `upload`、`download`、`mirror`（双向，以较新的文件为准）、`overwrite`（首选项中设定的方向）和 `cancel`。

## 密码与登录

在脚本中，请用环境变量传递密码，其他用户看不到它们：

| 变量 | |
| --- | --- |
| `UDUCK_PASSWORD` | 服务器的密码 |
| `UDUCK_TARGET_PASSWORD` | `--copy` 的第二台服务器的密码 |
| `UDUCK_PASSPHRASE` | 私钥的密码 |
| `UDUCK_VAULT_PASSPHRASE` | 保险库的密码 |

需要在浏览器中登录的服务，第一次必须有人操作：用这台电脑的同一个用户在终端中运行一次命令，或者用桌面应用连接一次。以后运行时会沿用这次登录。这些服务还需要[客户端 ID](oauth.md)。

没有终端时，`uduck` 绝不会等待回答，而是以错误结束，并说明缺少哪个选项。

- **未知的 SFTP 服务器：** 请事先把服务器的密钥加入 `~/.ssh/known_hosts`。`--assumeyes` 会接受任何未知的服务器，也会接受无效的证书，因此只应在您信任的网络中使用。
- **已存在的文件：** 用 `--existing` 选择操作。

## 首选项

每个首选项都可以用同名的环境变量为某一次运行设置：

```sh
env "s3.default.storageclass=STANDARD_IA" uduck --upload s3:/bucket/ file        # Linux、macOS
```

```powershell
${env:s3.default.storageclass} = 'STANDARD_IA'; uduck --upload s3:/bucket/ file   # PowerShell
```

不能使用带点的名称时，请写作 `UPLOADDUCK_` 加上大写并以下划线连接的名称：`UPLOADDUCK_S3_DEFAULT_STORAGECLASS`。首选项的**高级**（Advanced）页面列出了所有名称。

## 退出代码

| 代码 | |
| --- | --- |
| 0 | 全部成功 |
| 1 | 出现错误，或有文件没有传输 |
| 2 | 参数错误 |
| 3 | 无法连接到服务器 |
| 4 | 登录失败，或服务器不受信任 |
| 5 | 文件或文件夹不存在 |
| 130 | 被 Ctrl+C 中断 |
| 143 | 被终止 |

结果写入标准输出，消息写入标准错误。
