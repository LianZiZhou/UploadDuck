# 协议

[English](../protocols.md)

本页说明每个协议能做什么，以及测试到什么程度。各表依据 2026 年 12 月的源代码和测试编写。

> **没有任何协议用真实的云帐户测试过。** 在测试中，Dropbox、Amazon S3、Google Drive 等服务由其他程序代替，具体见各表的最后一列。用于重要工作之前，请先用文件的副本试用。[已知限制](known-limits.md)说明了哪些情况可能造成数据丢失。

## 最后一列的含义

| 用语 | 含义 |
| --- | --- |
| **服务器** | 其他项目实现同一协议的程序。它并不是针对 UploadDuck 编写的，因此测试通过是有意义的。 |
| **替代服务器** | 根据厂商文档为 UploadDuck 的测试编写的服务器。它会拒绝文档不允许的请求，但也会重复我们自己的误解。 |
| **替代服务器，API 描述** | 同上，并且每个请求还会对照厂商提供的机器可读 API 描述进行检查。 |
| **向量** | 公开发布的、结果已知的示例，用于签名和加密。 |

每个协议还要通过一组公共的基础测试：列出、读取、写入、重命名和删除文件与文件夹，其中包括特殊名称、空文件、不存在的文件和取消操作。

所用服务器及其版本列在[本页末尾](#测试中使用的程序)。它们都与 UploadDuck 在同一台电脑上运行，没有经过真实的网络。其中许多还通过了更长的测试：错误的密码、未知的证书、特殊名称、大量文件、并行会话、中断并续传 96 MiB 的文件，以及在传输过程中重新启动服务器。

## 总览

| 协议 | 标识符 | 地址 | 登录方式 | 测试对象 |
| --- | --- | --- | --- | --- |
| [FTP](#ftp-与-ftp-ssl) | `ftp` | `ftp://` | 密码、匿名 | 服务器 |
| [FTP-SSL](#ftp-与-ftp-ssl) | `ftps` | `ftps://` | 密码、客户端证书、匿名 | 服务器 |
| [SFTP](#sftp) | `sftp` | `sftp://` | 密码、密钥、证书、代理程序（agent）、一次性验证码、Kerberos | 服务器 |
| [WebDAV](#webdav) | `dav`、`davs` | `dav://`、`davs://` | 密码（Basic、Digest、NTLM）、Kerberos、客户端证书、匿名 | 服务器 |
| [SMB](#smb) | `smb` | `smb://` | 密码（NTLM）、来宾、匿名 | 服务器（SMB 2.0.2、2.1、3.0）、替代服务器（SMB 3.1.1） |
| [iRODS](#irods) | `irods` | `irods://` | 密码、PAM、匿名 | 替代服务器 |
| [Nextcloud](#nextcloudowncloud-与-opencloud) | `nextcloud` | `nextcloud://` | 应用密码 | 服务器前的替代层 |
| [ownCloud、OpenCloud](#nextcloudowncloud-与-opencloud) | `owncloud` | `owncloud://` | 应用密码、浏览器 | 服务器前的替代层 |
| [CTERA Portal](#托管的-webdav-服务) | `ctera` | `ctera://` | 密码 | 服务器前的替代层 |
| [GMX、WEB.DE、mail.com](#托管的-webdav-服务) | `eue` | `eue:/` | 应用专用密码 | 服务器 |
| [freenet Cloud](#托管的-webdav-服务) | `freenet` | `freenet:/` | 密码 | 服务器 |
| [Amazon S3 及兼容服务](#amazon-s3-及兼容服务) | `s3` | `s3:/` | 访问密钥、AWS 登录、浏览器、匿名 | 服务器 |
| [Google Cloud Storage](#google-cloud-storage) | `googlestorage` | `gs:/` | 浏览器、服务帐号 | 服务器（文件）、替代服务器，API 描述 |
| [Azure Blob Storage](#azure-blob-storage) | `azure` | `azure:/` | 访问密钥、SAS、浏览器、匿名 | 服务器 |
| [Backblaze B2](#backblaze-b2) | `b2` | `b2:/` | 应用密钥 | 替代服务器 |
| [OpenStack Swift、Rackspace](#openstack-swift) | `swift` | `swift://` | 密码、应用凭据、API 密钥 | 服务器（Swift）、替代服务器（Rackspace） |
| [Spectra BlackPearl](#spectra-blackpearl) | `spectra` | `spectra://` | 访问密钥 | 替代服务器 |
| [Google Drive](#google-drive) | `googledrive` | `googledrive:/` | 浏览器 | 替代服务器，API 描述 |
| [Microsoft OneDrive](#microsoft-onedrive-与-sharepoint) | `onedrive` | `onedrive:/` | 浏览器 | 替代服务器 |
| [Microsoft SharePoint](#microsoft-onedrive-与-sharepoint) | `sharepoint`、`sharepoint-site` | `sharepoint:/` | 浏览器 | 替代服务器 |
| [Dropbox](#dropbox) | `dropbox` | `dropbox:/` | 浏览器 | 替代服务器，API 描述 |
| [Box](#box) | `box` | `box:/` | 浏览器 | 替代服务器，API 描述 |
| [Files.com](#filescom) | `filescom` | `files.com://` | 密码、API 密钥 | 替代服务器，API 描述 |
| [DRACOON](#dracoon) | `dracoon` | `dracoon:/` | 浏览器、密码 | 替代服务器，API 描述 |
| [pCloud](#pcloud) | `pcloud` | `pcloud:/` | 密码、浏览器 | 替代服务器 |
| [Storegate](#storegate) | `storegate` | `storegate:/` | 浏览器 | 替代服务器 |
| [DeepBox](#deepbox) | `deepbox` | `deepbox:/` | 浏览器 | 替代服务器，API 描述 |
| [本地磁盘](#本地磁盘) | `file` | `file:/` | 无 | 真实的文件系统，仅 Windows |

*浏览器*表示在服务的网站上登录，需要[您自己的 OAuth 客户端](oauth.md)。

### Kerberos

SFTP、WebDAV 和 HTTP 代理可以用 Kerberos 票据代替密码登录。UploadDuck 本身不登录 Kerberos：请先用 `kinit` 获取票据，并使用服务器的完整主机名连接。

- **票据：** MIT Kerberos 格式的文件（版本 3 和 4），以及包含多个此类文件的文件夹（`DIR:`）。已用 Java 的 `kinit` 和 Apache Kerby 生成的文件验证；文件夹由测试生成。
- **加密：** 使用 SHA-1（RFC 3962）和 SHA-2（RFC 8009）的 AES，不支持 RC4 和 DES。已用 RFC 中的示例和 Java 的 GSS-API 验证；SHA-2 所用的 KDC 是为测试编写的。
- **配置：** `krb5.conf` 中的领域、`domain_realm`、加密类型，以及通过 DNS 查找 KDC。已用 Apache Kerby 验证；DNS 由测试模拟。
- **多个领域：** 领域之间的信任，已用 Apache Kerby 验证；转介（referral），已用为测试编写的 KDC 验证。

**无法使用 Windows 登录的票据和 macOS 内存中的票据**，因为只有系统的库才能读取它们；Linux 上的 `KEYRING:` 和 `KCM:` 也是如此。请选择一个文件并重新登录，例如在 `kinit` 和 UploadDuck 的环境中设置 `KRB5CCNAME=/tmp/krb5cc_1000`。默认文件必须属于您本人，且其他用户不能读取。

选项 `ssh.authentication.gssapi.enable` 和 `webdav.negotiate.enable` 可以关闭 Kerberos。对于 SFTP，`ssh.authentication.gssapi.ticketcache` 指定票据文件，`ssh.authentication.gssapi.realm` 指定服务器的领域。票据文件只从首选项读取，绝不从书签或配置文件读取，因为制作该文件的人可以让假冒的服务器看起来是真的。

MIT Kerberos for Windows 把票据保存在内存中。如果已安装它，SFTP 登录会用其程序 `klist.exe` 和 `kcpytkt.exe` 把登录票据复制到一个私有文件，读取后立即删除该文件。`ssh.authentication.gssapi.mit` 可以关闭此功能，`ssh.authentication.gssapi.mit.directory` 指定程序所在的文件夹，`ssh.authentication.gssapi.mit.directory.find` 决定是否在 Program Files 中查找它。这三个选项都只从首选项读取。**此功能只用根据 MIT Kerberos 源代码编写的替代程序测试过，从未用真正的 MIT Kerberos for Windows 测试。** WebDAV 和代理不使用这些票据。

配置文件 *SFTP (Kerberos Authentication)* 会在书签中增加服务器领域的输入框。

未测试：以 MIT Kerberos 和 Active Directory 作为 KDC，以 OpenSSH、IIS 和 Apache 作为服务器，以及在 macOS 和 Linux 上的使用。`.github/interop` 中准备了在 Linux 上使用 MIT Kerberos、OpenSSH 和 Apache 的测试，但从未运行过。

## FTP 与 FTP-SSL

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 连接 | 主动和被动模式、IPv6、代理；使用 `AUTH TLS` 或从一开始就启用的 TLS（选项 `ftp.tls.implicit`）、在数据通道上恢复 TLS 会话、客户端证书 | 服务器：pyftpdlib 与 pyOpenSSL；SFTPGo（主动模式、`AUTH TLS`）；Apache FtpServer（被动模式、两种 TLS）；rclone（主动模式、不使用 TLS） |
| 列表 | MLSD、STAT、LIST；UNIX、IIS、OS/2、NetWare、VMS、z/OS、AS/400 和 EPLF 格式 | 列表样本；z/OS 和 VMS 使用替代服务器 |
| 传输 | 续传下载和上传、大文件 | 服务器：pyftpdlib、SFTPGo、Apache FtpServer、rclone |
| 属性 | 权限、所有者、组、日期和校验和（服务器有相应命令时） | 替代服务器；校验和还用 SFTPGo 测试过 |
| 其他 | 任意 FTP 命令、字符集、时区 | 服务器：pyftpdlib |

续传时，rclone 的 FTP 服务器会损坏文件。UploadDuck 会发现这一点，并重新上传文件。使用 TLS 时，该服务器不加密数据连接，因此 UploadDuck 拒绝使用它。

未测试：vsftpd、ProFTPD、Pure-FTPd、IIS 等常见服务器。

## SFTP

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 登录 | 密码、带一次性验证码的 keyboard-interactive、多步登录、过期密码；OpenSSH、PEM 和 PuTTY 格式的密钥、OpenSSH 证书、代理程序（agent）、代理程序中的 FIDO2 密钥；[Kerberos](#kerberos)（`gssapi-with-mic`） | 服务器：asyncssh、SFTPGo（密码、加密的密钥、同时使用密钥和密码、一次性验证码）；由 OpenSSH 和 PuTTY 生成的密钥；Kerberos 使用 Apache MINA SSHD |
| 连接 | `~/.ssh/config` 中的别名、跳板主机和 `ProxyCommand`；`known_hosts` | 服务器：asyncssh |
| 文件 | 续传、符号链接、权限、所有者、组、日期、可用空间、在服务器上复制 | 服务器：OpenSSH 的 SFTP 服务器、asyncssh、SFTPGo、rclone |
| 服务器提供 shell 时 | 命令、校验和、创建和解开归档（tar、zip） | Git for Windows 的 shell；`zip` 由测试程序代替 |

在修正一个[缺陷](known-limits.md#中断的传输)之后，对继续中断的上传进行了充分测试：用 SFTPGo 中断了 228 次，方式包括用户停止、连接断开，以及程序或服务器终止。之后所有文件都完整且正确。用 rclone 和 OpenSSH 的 SFTP 服务器进行的较少次数的测试，结果相同。

OpenSSH 的 SFTP 服务器在 asyncssh 之后运行，登录由 asyncssh 完成。未测试：带有自身登录功能的完整 OpenSSH 服务器。不支持脱离代理程序使用 FIDO2 密钥。

## WebDAV

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 登录 | Basic、Digest（MD5、SHA-256、SHA-512/256）、NTLM、[Kerberos](#kerberos)（`Negotiate`）、客户端证书 | 服务器：wsgidav、Apache httpd（Basic、Digest、客户端证书）、作为代理的 nginx（客户端证书），Kerberos 使用 Apache Tomcat；RFC 2617 和 RFC 7616 的示例；Windows 的 NTLM 实现 |
| 文件 | 在服务器上移动和复制、配额、锁定，服务器允许时可以续传 | 服务器：wsgidav、Apache httpd（包括位于 nginx 之后）、Apache Tomcat、Apache Jackrabbit、SFTPGo、rclone |
| 属性 | 日期、自定义属性 | 服务器：wsgidav、Apache httpd |
| 特殊行为 | nginx、IIS、SharePoint、SabreDAV | 模仿它们的替代服务器 |

nginx 的 DAV 模块不能列出文件夹，因此 nginx 只能作为代理使用，或者需要扩展模块；连接时 UploadDuck 会说明这一点。未测试：带有该扩展模块的 nginx、IIS 和 SharePoint。附带的 WebDAV 服务商配置文件所含的地址来自服务商的文档，均未实际试用。

## SMB

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 版本 | SMB 2.0.2 至 3.1.1；签名；AES-CCM 和 AES-GCM 加密。不支持 SMB 1 | SMB 2.0.2：服务器（impacket）。带签名的 SMB 2.1 和 3.0：服务器（SMBLibrary）。SMB 3.1.1 和加密：替代服务器，smbprotocol 和 impacket 的客户端可以与之通信；Microsoft 发布的通信记录 |
| 登录 | NTLMv2、来宾、匿名。不支持 Kerberos | 服务器：impacket；公开发布的示例 |
| 文件 | 共享列表、续传、在服务器上复制、重命名、锁定、日期、DOS 属性、符号链接、可用空间 | 服务器：impacket、SMBLibrary；替代服务器 |
| 其他 | DFS；来自快照的以前版本，在列表中也可显示；被替换的文件保留其权限 | 替代服务器 |

未测试：Windows 服务器、Samba 和网络存储设备。

## iRODS

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 连接 | iRODS 4.2、4.3 和 5；TLS；原生登录、PAM、交互式 PAM、匿名 | 替代服务器，官方 Python 客户端也可以与之通信 |
| 文件 | 并行上传、续传、校验和、在服务器上移动和复制、回收站 | 替代服务器 |
| 属性 | 访问权限、属性-值-单位三元组、日期 | 替代服务器 |

未测试：真实的 iRODS 服务器。

## Nextcloud、ownCloud 与 OpenCloud

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 登录 | 应用密码；Infinite Scale 和 OpenCloud 可用浏览器 | 替代服务器 |
| 上传 | 大文件分段上传（Nextcloud、ownCloud 10）或使用 TUS（Infinite Scale、OpenCloud）；续传；校验和 | 服务器（wsgidav）前的替代层 |
| 版本与回收站 | 列出、读取和恢复 | 替代服务器 |
| 共享 | 带密码和有效期的下载和上传链接、与用户共享 | 替代服务器 |
| 其他 | 空间（Spaces）、锁定、配额、日期 | 替代服务器；锁定和文件：wsgidav |

未测试：这些产品的真实安装。

## 托管的 WebDAV 服务

| 服务 | 在 WebDAV 之外支持的功能 | 验证方式 |
| --- | --- | --- |
| CTERA Portal | 登录表单、版本、公开链接、用户的权限 | 服务器（wsgidav）前的替代层；CTERA API 指南的示例 |
| GMX、WEB.DE、mail.com | 各服务的地址。不使用锁定，因为据称在那里不可靠 | 服务器：wsgidav |
| freenet Cloud | 每次上传都预先声明长度 | 服务器：拒绝其他上传方式的 wsgidav |

未测试：这些服务本身。

## Amazon S3 及兼容服务

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 签名 | 版本 4，包括分块和预签名链接；旧服务器使用版本 2 | AWS 测试套件和开发者指南的向量；检查每个请求的 moto |
| 文件 | 并行分段上传、续传、校验和、在服务器上复制、搜索 | 服务器：moto、RustFS、SeaweedFS、VersityGW、rclone |
| 属性 | ACL、元数据、存储类别、加密（包括 KMS）、生命周期、版本控制、日志记录、传输加速、从 Glacier 恢复 | 服务器：moto。元数据还用 RustFS、SeaweedFS、VersityGW 和 rclone 测试过，版本用前三者，加密用 RustFS |
| 链接 | 公开链接和预签名链接 | 服务器：moto。预签名链接还用 RustFS、SeaweedFS、VersityGW 和 rclone 测试过 |
| AWS 登录 | AssumeRole、MFA、OpenID Connect、AWS 命令行的配置、实例和容器角色 | STS：moto，AssumeRole 还用 RustFS 测试过；其他：对照 botocore 服务模型检查的替代服务器 |
|  | IAM Identity Center、AWS 控制台登录 | 对照 botocore 服务模型检查的替代服务器 |
| 内容分发 | CloudFront、KeyCDN、静态网站 | CloudFront 和网站：moto；KeyCDN：替代服务器 |

未测试：Amazon S3 本身，以及所有商业服务商。附带的 S3 服务商配置文件所含的地址来自服务商的文档，均未实际试用。

## Google Cloud Storage

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 登录 | 浏览器、服务帐号 | 替代服务器 |
| 文件 | 可续传的上传和并行上传、校验和、在服务器上复制、搜索 | 替代服务器，API 描述；服务器：fake-gcs-server，不包括分段上传；并行上传另用 moto 测试 |
| 属性 | ACL、元数据、存储类别、版本控制、生命周期、日志记录、日期、网站 | 替代服务器，API 描述 |
| 链接 | 公开链接和签名链接 | Google 的签名链接向量 |

未测试：真实的服务。

## Azure Blob Storage

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 登录 | 访问密钥、共享访问签名、匿名 | 服务器：Microsoft 的模拟器 Azurite |
|  | 在浏览器中用 Microsoft Entra ID 登录 | 使用测试令牌的 Azurite；租户查询：替代服务器 |
| 文件 | 分段上传、续传、追加 Blob 和页 Blob、在服务器上复制 | 服务器：Azurite |
| 属性 | 元数据、访问层、从存档恢复、版本、快照、公共访问、日志记录 | 服务器：Azurite |
| 分层命名空间 | 重命名文件夹、权限、所有者、访问控制列表（Data Lake Storage） | 替代服务器 |
| 链接 | 签名链接 | 服务器：Azurite |

未测试：真实的服务。

## Backblaze B2

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 登录 | 应用密钥，包括限定存储桶、前缀或权限的密钥 | 替代服务器 |
| 文件 | 大文件并行分段上传、续传、校验和、在服务器上复制、搜索 | 替代服务器；公开发布的名称编码示例 |
| 属性 | 版本、生命周期、加密、私有和公开存储桶、元数据 | 替代服务器 |
| 链接 | 公开链接和有期限的链接 | 替代服务器 |

未测试：真实的服务。

## OpenStack Swift

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 登录 | Keystone 3（密码或应用凭据）、版本 1；多个区域 | 服务器：OpenStack Keystone、OpenStack Swift |
| | Keystone 2、Rackspace API 密钥 | 替代服务器 |
| 文件 | 静态或动态大对象、续传、校验和、在服务器上复制 | 服务器：OpenStack Swift |
| 属性 | 访问列表、元数据、版本、配额 | 服务器：OpenStack Swift |
| | 存储策略 | 替代服务器 |
| 链接 | 临时链接 | 服务器：OpenStack Swift；公开发布的示例 |
| | Rackspace Cloud Files CDN | 替代服务器 |

Swift 在单个进程中运行，数据保存在内存里。未测试：由多台机器组成的集群和 Rackspace 服务。

## Spectra BlackPearl

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 传输 | 包含多个文件的作业、等待磁带和缓存、校验和 | 替代服务器；厂商程序库的示例 |
| 存储桶 | 数据策略、版本、副本的位置、从磁带取回文件 | 替代服务器 |

不能在服务器上重命名文件。未测试：真实的 BlackPearl 网关。

## Google Drive

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 文件 | 我的云端硬盘、共享云端硬盘、与您共享的文件、快捷方式；可续传的上传、在服务器上复制、回收站、搜索 | 替代服务器，API 描述 |
| Google 文档 | 显示为链接，或者导出（docx、xlsx、pptx、pdf） | 替代服务器，API 描述 |
| 属性 | 版本、自定义属性、日期、校验和、存储空间 | 替代服务器，API 描述 |
| 共享 | 公开链接 | 替代服务器，API 描述 |

未测试：真实的服务。

## Microsoft OneDrive 与 SharePoint

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 帐户 | 个人版和企业版 OneDrive、SharePoint 站点和文档库、Microsoft 365 组的文档库 | 替代服务器 |
| 文件 | 可续传的上传、在服务器上复制和移动、回收站、搜索 | 替代服务器 |
| 属性 | 版本、日期、存储空间、签出（个人帐户除外） | 替代服务器 |
| 校验和 | QuickXorHash | 用 Microsoft 的实现生成的向量 |
| 共享 | 带密码和有效期的链接 | 替代服务器 |

未测试：真实的服务，包括世纪互联在中国运营的云。

## Dropbox

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 文件 | 个人和团队文件夹、并行上传、在服务器上复制和移动、已删除的文件、搜索 | 替代服务器，API 描述 |
| 属性 | 版本、校验和、存储空间、锁定 | 替代服务器，API 描述；公开发布的校验和示例 |
| 共享 | 带密码和有效期的链接、文件请求、临时链接 | 替代服务器，API 描述 |

未测试：真实的服务。

## Box

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 文件 | 并行上传、续传、在服务器上复制和移动、回收站、搜索 | 替代服务器，API 描述 |
| 属性 | 版本、元数据、校验和、存储空间、锁定 | 替代服务器，API 描述 |
| 共享 | 共享链接 | 替代服务器，API 描述 |

未测试：真实的服务。

## Files.com

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 登录 | 密码加一次性验证码、API 密钥 | 替代服务器，API 描述 |
| 文件 | 并行上传、续传、在服务器上复制和移动、搜索 | 替代服务器，API 描述 |
| 属性 | 元数据、日期、校验和、锁定 | 替代服务器，API 描述 |
| 共享 | 下载和上传链接 | 替代服务器，API 描述 |

未测试：真实的服务。

## DRACOON

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 文件 | 数据室和文件夹、并行上传、续传、在服务器上复制和移动、搜索 | 替代服务器，API 描述 |
| 加密 | 使用 2048 位和 4096 位密钥的端到端加密数据室 | 厂商程序库的向量；替代服务器 |
| 属性 | 分类、有效期、备注、日期、版本、配额 | 替代服务器，API 描述 |
| 共享 | 下载和上传链接 | 替代服务器，API 描述 |

未测试：真实的服务器。

## pCloud

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 登录 | 不发送密码本身的密码登录、第二因素、浏览器；两个区域 | 替代服务器 |
| 文件 | 分段上传、续传、在服务器上复制和移动、回收站、搜索 | 替代服务器 |
| 属性 | 版本、日期、校验和、存储空间 | 替代服务器 |
| 共享 | 下载和上传链接 | 替代服务器 |

回收站和版本取决于 pCloud 允许应用做什么。未测试：真实的服务。

## Storegate

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 文件 | 分段上传、续传、在服务器上复制和移动、回收站、搜索 | 替代服务器 |
| 属性 | 版本、锁定、存储空间 | 替代服务器 |
| 共享 | 下载和上传链接 | 替代服务器 |

Storegate 没有发布可供替代服务器对照的 API 描述。未测试：真实的服务。

## DeepBox

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 文件 | 带有收件箱、文档和回收站的 Box；在服务器上复制和移动；日期 | 替代服务器，API 描述 |
| 共享 | 下载和上传链接 | 替代服务器，API 描述 |

上传不能续传。未测试：真实的服务。

## 本地磁盘

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 文件 | 续传、复制、移动、符号链接、日期、校验和、可用空间、超过 260 个字符的路径 | Windows 的文件系统（NTFS） |
| 属性 | macOS 和 Linux 上的权限、所有者和组 | 未验证：测试还没有在这些系统上运行过 |

## Cryptomator 保险库

保险库可以用于所有协议。

| 方面 | 支持的功能 | 验证方式 |
| --- | --- | --- |
| 格式 | 6、7 和 8（SIV_CTRMAC、SIV_GCM）；Unified Vault Format | 由 Cryptomator 自己的程序库（cryptofs）写入的保险库 |
| 新建保险库 | 格式 7 和 8 | 由 UploadDuck 重新读取。**未用** Cryptomator **验证** |
| 基本算法 | AES-SIV、AES-GCM、scrypt、密钥封装 | 公开发布的向量 |

## 测试中使用的程序

*Node.js* 和 *Electron* 两列是 2026 年 12 月 26 日的结果，包括更长的测试和针对各服务器特性的测试。使用 Node.js 时，655 项测试通过，最终没有失败；其中 25 项是本地磁盘的测试，没有列在表中。如果服务器或协议没有某项功能，相应的测试会跳过。

- 有少数测试起初失败，原因是另一个程序占用了同一网络端口，或者本机上的连接超时。重新运行后都已通过。
- SFTP 和 SMB 的测试全部使用传输功能的最后版本运行。其他协议只用该版本重新运行了中断传输的测试。
- 应用程序包含 Electron，其 Node.js 使用另一个加密库。只有一部分测试用它运行过，主要是使用加密连接的测试；其中 FTP、WebDAV 和 S3 的测试是在传输功能最后一次更改之前运行的。
- 所有测试都在 Windows 11 上运行。

没有结果的程序用于各个协议自己的测试。

| 程序 | 版本 | 协议 | Node.js | Electron |
| --- | --- | --- | --- | --- |
| Apache httpd | 2.4.72 | WebDAV | 64 项通过，11 项跳过 | 24 项通过 |
| nginx | 1.30.9 | WebDAV 的代理 | 24 项通过，3 项跳过 | 24 项通过 |
| Apache Tomcat | 11.0.30 | WebDAV | 20 项通过，4 项跳过 | – |
| Apache Jackrabbit | 2.22.5 | WebDAV | 20 项通过，4 项跳过 | – |
| SFTPGo | 2.8.0 | FTP、SFTP、WebDAV | 111 项通过，21 项跳过 | 72 项通过 |
| rclone | 1.76.1 | FTP、SFTP、WebDAV、S3 | 107 项通过，23 项跳过 | 43 项通过 |
| Apache FtpServer | 1.2.1 | FTP | 59 项通过，13 项跳过 | 40 项通过 |
| OpenSSH sftp-server (Git for Windows) | 2.52.0 | SFTP | 18 项通过，6 项跳过 | 18 项通过 |
| SMBLibrary | 1.5.8 | SMB | 63 项通过，12 项跳过 | – |
| RustFS | 1.1.0 | S3 | 51 项通过，5 项跳过 | 22 项通过 |
| SeaweedFS | 4.59 | S3 | 27 项通过，4 项跳过 | – |
| VersityGW | 1.12.0 | S3 | 27 项通过，4 项跳过 | – |
| Azurite | 3.38.0 | Azure Blob Storage | 21 项通过，3 项跳过 | – |
| fake-gcs-server | 1.56.1 | Google Cloud Storage | 18 项通过，6 项跳过 | – |
| wsgidav | 4.4.1 | WebDAV | – | – |
| pyftpdlib | 2.2.0 | FTP | – | – |
| asyncssh | 2.25.0 | SFTP | – | – |
| impacket | 0.13.1 | SMB | – | – |
| moto | 5.2.7 | S3、STS、CloudFront、Google Cloud Storage | – | – |
| OpenStack Swift | 2.38.3 | Swift | – | – |
| OpenStack Keystone | 30.0.0 | Swift 的登录 | – | – |
