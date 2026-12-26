# 使用自己的 OAuth 客户端

[English](../oauth.md)

有些服务不接受 UploadDuck 直接提交的用户名和密码，而是让您在它们的网站上登录，然后发给 UploadDuck 一个令牌。为此，服务需要知道是哪个应用在请求访问：应用必须有一个**客户端 ID**（client ID），有些服务还要求**客户端密钥**（client secret）。

UploadDuck 不内置任何客户端 ID，也不使用其他程序的客户端 ID。对于您使用的每个服务，您需要自己注册一次客户端。本页说明具体做法。**没有客户端就不能使用 Google Drive、OneDrive、SharePoint、Dropbox、Box、Storegate、DeepBox、ownCloud Infinite Scale、OpenCloud，以及通过 Microsoft Entra ID 登录的 Azure。** 这一点与自带客户端的 Cyberduck 不同。

> **验证程度。** 本页的步骤、重定向地址和权限范围已于 2026 年 12 月与 UploadDuck 的源代码以及各厂商的公开文档核对。目前还没有人用 UploadDuck 登录过这些真实服务。厂商文档没有说明的地方，相应章节会明确指出。

## 总览

| 服务 | 首选项前缀 | 需要注册的重定向地址 | 客户端密钥 | 由谁注册 |
| --- | --- | --- | --- | --- |
| [Google Drive](#google-drive-与-google-cloud-storage) | `googledrive` | 无 | 需要 | 您自己 |
| [Google Cloud Storage](#google-drive-与-google-cloud-storage) | `googlestorage` | 无 | 需要 | 您自己 |
| [Microsoft OneDrive](#microsoft-onedrive-与-sharepoint) | `onedrive` | `http://localhost/callback` | 不需要 | 您自己 |
| [Microsoft SharePoint](#microsoft-onedrive-与-sharepoint) | `sharepoint` | `http://localhost/callback` | 不需要 | 您自己 |
| [Microsoft SharePoint Site](#microsoft-onedrive-与-sharepoint) | `sharepoint-site` | `http://localhost/callback` | 不需要 | 您自己 |
| [Azure Blob Storage（Entra ID 登录）](#使用-microsoft-entra-id-登录-azure-blob-storage) | `azure-entra` | `http://localhost/callback` | 不需要 | 您自己 |
| [Dropbox](#dropbox) | `dropbox` | `http://localhost:38927/callback` | 不需要 | 您自己 |
| [Box](#box) | `box` | `http://127.0.0.1/callback` | 需要 | 您自己 |
| [DRACOON](#dracoon) | `dracoon` | `x-uploadduck-action:oauth` | 以注册时为准 | 服务器的配置管理员 |
| [pCloud](#pcloud) | `pcloud` | `http://127.0.0.1:38927/callback` | 需要 | 您自己 |
| [Storegate](#storegate) | `storegate` | `http://localhost:38927/callback` | 以发放时为准 | Storegate |
| [DeepBox](#deepbox) | `deepbox` | `http://localhost/callback` | 以发放时为准 | DeepCloud |
| [ownCloud Infinite Scale](#owncloud-infinite-scale-与-opencloud) | `owncloud-ocis` | `http://127.0.0.1/` | 不需要 | 服务器管理员 |
| [OpenCloud](#owncloud-infinite-scale-与-opencloud) | `owncloud-opencloud` | `http://127.0.0.1/` | 不需要 | 服务器管理员 |
| [Amazon S3（OpenID Connect 登录）](#使用-openid-connect-登录-amazon-s3) | `s3-s3-oidc-entra`、`s3-s3-oidc-google` | 取决于身份提供方 | 取决于身份提供方 | 您自己，另需 AWS 账户管理员 |

以下情况不需要客户端：FTP、SFTP、WebDAV、SMB、iRODS、Nextcloud 与 ownCloud 10（使用应用密码）、Backblaze B2、OpenStack Swift、Files.com、使用访问密钥的 S3，以及 AWS 的 *IAM Identity Center* 和 *AWS Console Sign-In* 登录。上表中有三个服务还提供不需要客户端的登录方式：[Google Cloud Storage](#用服务帐号代替客户端)（服务帐号）、[DRACOON](#dracoon) 和 [pCloud](#pcloud)（密码）。

## 在 UploadDuck 中填写客户端

1. 打开**编辑 > 首选项**（Edit > Preferences），选择 **OAuth 客户端**（OAuth Clients）页面。
2. 选中服务。页面会显示重定向地址、简短说明，以及打开厂商注册页面的按钮。来自连接配置文件的服务，要先在**配置文件**（Profiles）页面启用才会出现在这里。
3. 粘贴客户端 ID；如果上表注明需要客户端密钥，再粘贴密钥，否则留空。

如果没有事先填写就直接连接，UploadDuck 会询问客户端 ID 和密钥，并可以保存它们。

这些值是普通的首选项：`<前缀>.oauth.clientid` 和 `<前缀>.oauth.clientsecret`，例如 `dropbox.oauth.clientid`。它们**未经加密**保存在[应用程序文件夹](installation.md#文件与文件夹)的 `preferences.json` 中。登录后得到的令牌则保存在操作系统的凭据存储里。

连接配置文件的前缀为 `<协议>-<厂商>`，例如 `owncloud-opencloud`。如果这个前缀下没有客户端，UploadDuck 会使用协议本身的客户端，在这里就是 `owncloud`。

命令行客户端使用同样的首选项。只想对某一次运行生效时，可以设置与首选项同名的环境变量，参见[命令行](cli.md#首选项)。

### 重定向地址

登录之后，浏览器会转到*重定向地址*，UploadDuck 在那里等待结果。

- `http://localhost/...` 和 `http://127.0.0.1/...` 指向您自己的电脑，UploadDuck 只在登录期间打开一个端口。请完全按照上表注册：这些服务会忽略端口，UploadDuck 使用任意空闲端口。`localhost` 与 `127.0.0.1` 不能互换。
- 带有端口 `38927` 的地址（Dropbox、pCloud、Storegate）必须逐字一致，因此 UploadDuck 不能改用其他端口，参见[下文](#端口-38927-被其他程序占用)。
- `x-uploadduck-action:oauth`（DRACOON）由操作系统交给已安装的 UploadDuck 打开。

## Google Drive 与 Google Cloud Storage

两个服务在同一个地方注册，一个客户端可以同时用于两者。这时请在 Google Drive 和 Google Cloud Storage 下各填写一次。

1. 打开 [Google Cloud 控制台](https://console.cloud.google.com/)，新建或选择一个项目。
2. 在 **APIs & Services > Library** 中启用 API：Google Drive 需要 **Google Drive API**，Cloud Storage 需要 **Google Cloud Storage JSON API**。
3. 打开 **Google Auth platform**。如果尚未配置，选择 **Get started**，填写应用名称和您的电子邮件地址。如果您有 Google Workspace 组织并且只有组织成员登录，受众选择 **Internal**，否则选择 **External**。
4. 受众为 *External* 时：在 **Audience** 页面的 **Test users** 中添加您的 Google 帐号。
5. 在 **Data Access** 页面添加权限范围：
   - Google Drive：`https://www.googleapis.com/auth/drive`
   - Google Cloud Storage：`https://www.googleapis.com/auth/devstorage.full_control`
6. 在 **Clients** 页面选择 **Create client**，应用类型选择 **Desktop app**。这里不需要填写重定向地址，桌面客户端接受任意端口的 `http://127.0.0.1`。
7. 复制客户端 ID **和**客户端密钥，或者下载文件。之后 Google 不会再显示密钥。

只要 *Audience* 页面上的发布状态是 *Testing*，**您就必须每七天重新登录一次**：Google 会在七天后终止测试用户的授权。受众为 *Internal* 时没有这个限制。受众为 *External* 时可以用 **Publish app** 更改状态，但访问 Drive 的全部文件属于*受限*（restricted）权限范围，Google 可能因此要求验证应用。

Google Workspace 管理员可以禁止未经批准的应用。这时请管理员放行您的客户端 ID。

### 用服务帐号代替客户端

Google Cloud Storage 也接受服务帐号。在 Google Cloud 控制台的 **IAM & Admin > Service Accounts** 中为它创建 JSON 密钥，然后在连接窗口的**更多选项**（More Options）中把该文件选为**私钥**（Private Key）。这样就不需要 OAuth 客户端。

资料来源：[桌面应用的 OAuth 2.0](https://developers.google.com/identity/protocols/oauth2/native-app)、[创建凭据](https://developers.google.com/workspace/guides/create-credentials)、[受众与测试用户](https://support.google.com/cloud/answer/15549945)、[Cloud Storage 的权限范围](https://docs.cloud.google.com/storage/docs/oauth-scopes)

## Microsoft OneDrive 与 SharePoint

同一个注册可以用于 OneDrive、SharePoint、SharePoint Site 和 Azure Blob Storage。请在每一项下都填写它的 ID。*SharePoint Site* 是一个配置文件，用于 SharePoint 没有列出的站点，需要在**配置文件**（Profiles）页面启用。

1. 登录 [Microsoft Entra 管理中心](https://entra.microsoft.com/)，打开 **Entra ID > App registrations > New registration**。
2. 输入名称。在 **Supported account types** 中选择 **Any Entra ID Tenant + Personal Microsoft accounts**。UploadDuck 使用所有帐户共用的登录地址，而 Microsoft 在那里会拒绝只限单个租户的注册。
3. 打开 **Authentication**，为 **Mobile and desktop applications** 平台添加重定向地址，并输入这个自定义地址：`http://localhost/callback`。不要选择 *Web* 或 *Single-page application* 平台。
4. 打开 **API permissions > Add a permission > Microsoft Graph > Delegated permissions**，添加：

   | 权限 | OneDrive | SharePoint | SharePoint Site |
   | --- | --- | --- | --- |
   | `Files.ReadWrite.All` | 是 | 是 | 是 |
   | `Sites.ReadWrite.All` | | 是 | 是 |
   | `GroupMember.Read.All` | | 仅用于组，见下文 | |
   | `User.Read` | 是 | 是 | 是 |
   | `offline_access` | 是 | 是 | 是 |

5. 从概述页面复制 **Application (client) ID**。不要创建客户端密钥，并在 UploadDuck 中把密钥留空：Microsoft 不接受桌面应用提交密钥。

**组：** SharePoint 还可以显示您所属的 Microsoft 365 组的文档库。请在**高级**（Advanced）页面把选项 `sharepoint.groups.enable` 设为 `true`。之后 UploadDuck 会请求权限 `GroupMember.Read.All`，它需要租户管理员用 **Grant admin consent** 同意。

如果要使用只限单个租户的注册，请用您的租户地址[创建一个连接配置文件](#使用其他地址的连接配置文件)。

**由世纪互联运营的 Microsoft 365（中国）** 是独立的云，需要单独注册。请启用 *Microsoft 365 China (21Vianet)* 配置文件，并在该云的门户中注册客户端。只供这个配置文件使用的客户端，其前缀是 `onedrive-china`。

资料来源：[注册应用](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app)、[添加重定向地址](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-redirect-uri)、[localhost 例外](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url#localhost-exceptions)、[Graph 权限](https://learn.microsoft.com/en-us/graph/permissions-reference)

## 使用 Microsoft Entra ID 登录 Azure Blob Storage

本节适用于协议 *Microsoft Azure Blob Storage (Microsoft Entra ID)*。使用访问密钥或共享访问签名时不需要客户端。

1. 按照 [OneDrive](#microsoft-onedrive-与-sharepoint) 一节注册应用，重定向地址同样是 `http://localhost/callback`。如果存储帐户属于注册应用所在的租户，这里只限单个租户的注册就够了，因为 UploadDuck 会向存储帐户查询它所属的租户。
2. 在 **API permissions** 中添加 **Azure Storage > Delegated permissions > user_impersonation**。UploadDuck 请求的权限范围是 `https://storage.azure.com/user_impersonation` 和 `offline_access`。
3. 在存储帐户的 **Access Control (IAM)** 中为您的用户分配数据角色：读写用 *Storage Blob Data Contributor*，只读用 *Storage Blob Data Reader*。仅仅是帐户的所有者还不够。
4. 在 *Microsoft Azure Blob Storage (Microsoft Entra ID)* 下填写客户端 ID，密钥留空。

资料来源：[使用 Microsoft Entra ID 授权](https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-azure-active-directory)、[Blob 数据的角色](https://learn.microsoft.com/en-us/azure/storage/blobs/assign-azure-role-data-access)

## Dropbox

1. 打开 [Dropbox 开发者控制台](https://www.dropbox.com/developers/console/apps)，创建一个使用 **scoped access**、访问类型为 **Full Dropbox** 的应用。如果选择 *App folder*，您只能看到一个文件夹。
2. 在 **Permissions** 选项卡中勾选以下权限范围并提交：

   | 权限范围 | 用途 |
   | --- | --- |
   | `account_info.read` | 帐户名称和存储空间 |
   | `files.metadata.read` | 列出文件 |
   | `files.content.read` | 下载 |
   | `files.content.write` | 上传、移动、删除 |
   | `sharing.read`、`sharing.write` | 共享链接 |
   | `file_requests.read`、`file_requests.write` | 文件请求 |

3. 在 **Settings** 选项卡中添加重定向地址：`http://localhost:38927/callback`。Dropbox 会逐字比较，包括端口。
4. 在同一选项卡中复制 **App key**，它就是客户端 ID。客户端密钥留空。

新建的应用只能用于您自己的 Dropbox 帐户。要用于其他帐户，请在 *Settings* 选项卡中选择 **Enable additional users**。以后如果更改了权限，请重新登录，因为已有的令牌仍然保持原来的权限。

资料来源：[OAuth 指南](https://docs.dropboxapi.com/dropbox-api/docs/oauth)、[授权](https://docs.dropboxapi.com/dropbox-api/docs/get-started/authorization)、[开发者指南](https://docs.dropboxapi.com/dropbox-api/docs/developer-resources/developer-guide)

## Box

1. 打开 [Box 开发者控制台](https://app.box.com/developers/console)，选择 **New App**，应用类型选择 **User**（OAuth 2.0）。类型以后不能更改。
2. 在应用的配置中添加重定向地址：`http://127.0.0.1/callback`。Box 会忽略回环地址的端口，其余部分必须一致。
3. 在 **Application Scopes** 中启用 **Read and write all files and folders stored in Box**（`root_readwrite`）。UploadDuck 不发送权限范围，Box 按这里启用的内容授权。
4. 复制客户端 ID **和**客户端密钥。

在企业中，可能需要管理员先在 Box 管理控制台批准该应用。

资料来源：[配置 OAuth 2.0](https://developer.box.com/guides/authentication/oauth2/oauth2-setup)、[权限范围](https://developer.box.com/guides/api-calls/permissions-and-errors/scopes)

## DRACOON

应用要在每台 DRACOON 服务器上分别注册，由具有*配置管理员*（configuration manager）角色的用户完成。

1. 在 DRACOON 网页版中打开 **Settings > Apps > My Apps**，选择 **Add**。
2. 输入名称，例如 *UploadDuck*。DRACOON 会自动给出客户端 ID 和客户端密钥。
3. **Grant type** 选择 `authorization_code`。
4. **Redirect URI** 填写 `x-uploadduck-action:oauth`。
5. 保存，然后在 UploadDuck 的 **DRACOON** 下填写客户端 ID 和客户端密钥。

DRACOON 的文档没有说明是否接受不含主机名的重定向地址。如果服务器拒绝它，请注册 `http://127.0.0.1:38927/callback`，并在**高级**（Advanced）页面把首选项 `dracoon.oauth.redirecturi` 设为同样的内容。这样也便于使用命令行客户端，否则它会要求您从浏览器复制地址。

**不使用客户端：** 配置文件 *DRACOON (Email Address)* 用电子邮件地址和密码登录。前提是服务器在 **Settings > Apps** 中启用了 *DRACOON Legacy Scripting Support*；通过 OpenID Connect 登录的用户不能使用这种方式。

资料来源：[Settings: Apps](https://cloud.support.dracoon.com/hc/en-us/articles/360018137839-Settings-Apps-incl-OAuth-app-registration)

## pCloud

**不使用客户端：** 在连接窗口中输入电子邮件地址和密码。这是最简单的方式。

使用客户端时，把用户名留空：

1. 打开 pCloud 开发者文档中的 [My applications](https://docs.pcloud.com/my_apps/)，登录后创建一个可以访问全部文件的应用。
2. 在应用设置中添加重定向地址：`http://127.0.0.1:38927/callback`。请逐字输入，包括端口：pCloud 的文档没有说明是否接受其他端口。
3. 复制 app key（客户端 ID）和 app secret（客户端密钥）。

资料来源：[authorize](https://docs.pcloud.com/methods/oauth_2.0/authorize.html)

## Storegate

Storegate 没有公开的应用注册页面。请联系 Storegate 的客户支持申请客户端，并提供以下信息：

- 桌面应用，使用带 PKCE（S256）的授权码流程
- 重定向地址：`http://localhost:38927/callback`
- 权限范围：`openid`、`api4`、`api4.settings`、`offline_access`

填写客户端 ID；如果同时得到了客户端密钥，也一并填写。本节没有可供核对的公开文档。

## DeepBox

DeepCloud 在 API 接入流程中发放客户端，参见 [Getting started](https://apidocs.deepcloud.swiss/deepbox/getting-started/)。请申请具有以下属性的客户端：

- 桌面应用，在 `deepcloud.swiss` 上使用带 PKCE（S256）的授权码流程
- 重定向地址：`http://localhost/callback`，端口任意
- 权限范围：`openid`

填写客户端 ID；如果同时得到了客户端密钥，也一并填写。DeepCloud 的公开文档只说明需要访问令牌，没有说明应用如何取得客户端。

## ownCloud Infinite Scale 与 OpenCloud

由服务器管理员注册 UploadDuck。两种服务器内置的身份提供方相同。用户在**首选项 > 配置文件**（Preferences > Profiles）中启用 *ownCloud Infinite Scale (OpenID Connect)* 或 *OpenCloud (OpenID Connect)*。

使用内置的身份提供方时，在配置文件（`ocis.yaml` 或 `opencloud.yaml`）的 `idp` 部分添加客户端：

```yaml
idp:
  clients:
    # 此列表会取代内置列表，请在这里重复标准客户端（web、desktop、Android、iOS）。
    - id: UploadDuck
      name: UploadDuck
      trusted: false
      secret: ""
      redirect_uris:
        - http://127.0.0.1/
      origins: []
      application_type: native
```

身份提供方会忽略端口。OpenCloud 的文档列出了[标准客户端](https://docs.opencloud.eu/docs/dev/server/services/idp/information)的条目。修改后请重新启动服务器。

使用 Keycloak 等其他身份提供方时，请创建一个公共客户端，采用带 PKCE 的授权码流程，重定向地址为 `http://127.0.0.1/`。UploadDuck 请求的权限范围是 `openid`、`offline_access`、`email` 和 `profile`，各个地址从服务器读取。

用户在 **OAuth 客户端**（OAuth Clients）页面填写客户端 ID（上例中为 `UploadDuck`）。两个配置文件启用后，在那里各有一项。

## 使用 OpenID Connect 登录 Amazon S3

UploadDuck 可以在 OpenID Connect 身份提供方登录，再用令牌换取临时的 AWS 凭据（`AssumeRoleWithWebIdentity`）。程序附带两个配置文件，可以在**首选项 > 配置文件**（Preferences > Profiles）中启用。

**客户端。** 在身份提供方注册：

| 配置文件 | 注册方式 | 重定向地址 | 权限范围 | 前缀 |
| --- | --- | --- | --- | --- |
| *AWS S3+STS (Google OpenID Connect)* | [Google](#google-drive-与-google-cloud-storage)，类型 *Desktop app*，不需要启用 API | 无 | `openid`、`email`、`profile` | `s3-s3-oidc-google` |
| *AWS S3+STS (Microsoft Entra ID)* | [Microsoft](#microsoft-onedrive-与-sharepoint)，平台 *Mobile and desktop applications*，不能只限单个租户 | `http://localhost/callback` | `openid`、`profile`、`offline_access` | `s3-s3-oidc-entra` |

每个配置文件启用后，在 **OAuth 客户端**（OAuth Clients）页面各有一项。

**AWS 账户。** 管理员在 IAM 控制台中完成以下操作：

1. 使用 Microsoft Entra ID 时：在 **Identity providers** 中添加类型为 *OpenID Connect* 的提供方，提供方 URL 为 `https://login.microsoftonline.com/<tenant ID>/v2.0`，*audience* 为客户端 ID。Google 已内置于 AWS，不要另行添加。
2. 为该提供方和 audience 创建一个 *web identity* 角色，并附加对存储桶有相应权限的策略。请在信任策略中限定您的用户，例如对 `sub` 设置条件。否则在该提供方拥有帐号的任何人都可以使用这个角色。
3. 在书签的**角色 ARN**（Role ARN）中填写角色的 ARN。不填写时 UploadDuck 会询问。

资料来源：[在 IAM 中创建 OpenID Connect 提供方](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html)

## 使用其他地址的连接配置文件

连接配置文件可以替换某个协议的地址、权限范围或客户端。使用只限单个 Microsoft 租户的注册，或者让 S3 使用其他 OpenID Connect 身份提供方时，就需要它。把下面的文本保存为扩展名为 `.cyberduckprofile` 的文件并修改，然后在**首选项 > 配置文件**（Preferences > Profiles）中用**从文件安装**（Install from File）添加。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Protocol</key><string>onedrive</string>
  <key>Vendor</key><string>example-tenant</string>
  <key>Description</key><string>OneDrive (Example Ltd)</string>
  <key>OAuth Authorization Url</key><string>https://login.microsoftonline.com/TENANT-ID/oauth2/v2.0/authorize</string>
  <key>OAuth Token Url</key><string>https://login.microsoftonline.com/TENANT-ID/oauth2/v2.0/token</string>
  <key>OAuth Client ID</key><string>CLIENT-ID</string>
</dict>
</plist>
```

用于 S3 时，协议填写 `s3`，并添加 `OAuth Redirect Url`、列表 `Scopes`，以及值为 `<true/>` 的 `Role Configurable`。只有在使用非 Amazon 的 S3 服务器时才需要 `STS Endpoint`。

## 登录失败时

| 提示 | 原因 |
| --- | --- |
| 重定向地址不匹配、`redirect_uri_mismatch`、`AADSTS50011` | 重定向地址没有完全按照总览注册，或者注册在了错误的平台下。 |
| `invalid_client`、`unauthorized_client` | 客户端 ID 或密钥错误或不完整，或者为没有密钥的客户端填写了密钥。 |
| `access_denied`、“应用已被屏蔽”、“未经验证” | 您的帐号不是该应用的测试用户，或者需要由您的组织批准该应用。 |
| *Port 38927 is needed to sign in but is used by another application* | 参见[下一节](#端口-38927-被其他程序占用)。 |
| 每周都要重新登录 | Google 应用的状态是 *Testing*，参见[上文](#google-drive-与-google-cloud-storage)。 |
| 可以列出文件，但不能共享或上传 | 注册中缺少某个权限范围或权限。添加后重新登录。 |

**查看 > 日志窗格**（View > Toggle Log Drawer）会显示连接的请求，其中不包含令牌和密钥。

### 端口 38927 被其他程序占用

这个问题涉及 Dropbox、pCloud 和 Storegate。端口被占用时不会打开浏览器，UploadDuck 会显示错误 *Port 38927 is needed to sign in but is used by another application*（登录需要端口 38927，但它正被其他程序使用）。此时登录还没有开始。

占用端口的往往就是 UploadDuck 自己：另一个窗口或 `uduck` 还在等待登录。请完成或取消那次登录。否则请找出占用端口的程序，关闭它，然后重新连接：

- Windows：`netstat -ano | findstr :38927` 的最后一列是进程 ID，可以在任务管理器的*详细信息*页面中查到对应的程序。
- macOS 和 Linux：`lsof -i :38927`

只有在浏览器中登录时才需要这个端口。登录之后，UploadDuck 更新令牌时不再使用它。
