# 第一次连接

[English](../getting-started.md)

## 连接到服务器

1. 选择**文件 > 打开连接**（File > Open Connection，`Ctrl+O`，Mac 上为 `Cmd+O`）。
2. 在顶部的列表中选择协议。服务提供商可以告诉您应使用哪一种。
3. 输入服务器名称、用户名和密码。也可以把完整的地址（例如 `sftp://user@example.net/folder/`）粘贴到**服务器**（Server）一栏，其他栏会自动填写。服务器名称中如果有空格或 `/ ? # @ % \` 等字符，会被拒绝，因为这样的地址可能指向与表面不同的服务器。
4. **更多选项**（More Options）中有私钥、客户端证书、初始路径、字符集等设置，具体取决于协议。
5. 选择**连接**（Connect）。

工具栏中的**快速连接**（Quick Connect）可以直接输入地址，不必打开窗口。

### 未知的服务器

- **SFTP：** 第一次连接时，UploadDuck 会显示服务器密钥的指纹。请先与服务提供商给出的指纹比较，再接受它。接受的密钥保存在 `~/.ssh/known_hosts` 中，与 OpenSSH 共用。如果已知服务器的密钥发生变化，您会看到警告：请询问管理员，因为可能有人在截取连接。
- **使用证书的加密连接**（FTP-SSL、HTTPS）：证书无效时会询问您。只有在您知道原因时才接受，例如这是您自己的测试服务器。
- **不加密的 FTP** 以明文发送密码。如果服务器也提供 FTP-SSL，UploadDuck 会建议改用它。如果您拒绝，它会在发送密码之前再询问一次；选择**断开连接**（Disconnect）会结束连接，不发送密码。只要服务器提供 SFTP 或 FTP-SSL，就请使用它们。
- **在其他服务器上使用您的 AWS 登录：** 书签可以使用 AWS 命令行的访问密钥、IAM Identity Center 或 AWS 控制台的登录。如果书签中的服务器不属于 Amazon，UploadDuck 会在使用它们之前询问。只有在您知道服务器由谁运营时才同意。

![关于无效证书的询问：窗口说明原因，显示颁发者、有效期和指纹，并提供“继续”和“断开连接”按钮](../images/certificate.png)

*使用自签名证书的测试服务器。如果您没有预料到这种情况，请选择**断开连接**（Disconnect）。*

### 云服务

Google Drive、OneDrive、SharePoint、Dropbox、Box、DRACOON 等服务会打开浏览器进行登录。它们需要您自己注册一次客户端 ID，参见[使用自己的 OAuth 客户端](oauth.md)。

对于 Nextcloud 和 ownCloud 10，请在帐户的安全设置中创建*应用密码*，用它代替平时的密码。GMX、WEB.DE 和 mail.com 同样要求使用应用专用密码。

列表中没有的服务提供商可能有对应的连接配置文件。**编辑 > 首选项 > 配置文件**（Edit > Preferences > Profiles）列出了附带的配置文件，其中包括许多 S3、WebDAV 和 OpenStack Swift 服务提供商，也可以在那里安装 `.cyberduckprofile` 文件。

## 书签

**书签 > 新建书签**（Bookmark > New Bookmark，`Ctrl+Shift+B`）保存当前连接。**书签 > 显示/隐藏书签**（Bookmark > Toggle Bookmarks）在文件和书签列表之间切换，双击书签即可连接。

**书签 > 导入**（Bookmark > Import）可以导入在您的电脑上找到的 Cyberduck、FileZilla、WinSCP、PuTTY、OpenSSH、Total Commander 等程序的服务器。书签是 `.duck` 文件，可以与 Cyberduck 互换。

## 传输文件

- **下载：** 选择**文件 > 下载**（File > Download），或者按住 `Alt` 键把文件拖到其他程序或桌面。文件会先下载；如果 UploadDuck 提示文件已准备好，请再拖一次。
- **上传：** 把文件拖入窗口，或选择**文件 > 上传**（File > Upload）。
- **同步：** 选中一个文件夹，然后选择**文件 > 同步**（File > Synchronize）。开始之前会先显示将要传输的内容。
- **编辑：** **文件 > 编辑**（File > Edit）在编辑器中打开文件，每次保存后自动上传。

**窗口 > 传输**（Window > Transfers）显示正在进行和已经完成的传输，也可以继续中断的传输。目前请不要继续已停止的 SFTP 上传，参见[已知限制](known-limits.md#中断的传输)。如果文件已经存在，UploadDuck 会询问如何处理；您可以在**编辑 > 首选项 > 传输**（Edit > Preferences > Transfers）中设定规则。

![首选项的“传输”页面，包含连接、下载和上传的设置，其中包括如何处理已有文件](../images/preferences.png)

## 加密保险库

**文件 > 新建加密保险库**（File > New Encrypted Vault）会创建一个 Cryptomator 格式的文件夹。文件名和内容在上传之前就在您的电脑上加密。忘记的密码无法恢复。

打开保险库所在的文件夹时，UploadDuck 会识别它并询问密码。

## 遇到问题时

1. **查看 > 日志窗格**（View > Toggle Log Drawer，`Ctrl+L`）显示 UploadDuck 与服务器之间的通信，其中不包含密码和令牌。
2. **帮助 > 显示日志文件**（Help > Show Log File）打开应用程序的日志。
3. 在[协议](protocols.md)中查看您所用的协议：那里说明了支持哪些功能，以及测试到什么程度。
4. [已知限制](known-limits.md)列出了不能使用的功能，以及连接中断后出现名称奇怪的文件时该怎么办。
