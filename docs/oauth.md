# Your own OAuth clients

[简体中文](zh-CN/oauth.md)

Some services do not accept a user name and password from UploadDuck. You log in on their website instead, and the service then gives UploadDuck a token. For this it wants to know which application is asking: the application needs a **client ID**, and with some services a **client secret** as well.

UploadDuck contains no client IDs and does not use those of other programs. You register your own client once with each service that you use. This page tells you how. **Without a client you cannot use Google Drive, OneDrive, SharePoint, Dropbox, Box, Storegate, DeepBox, ownCloud Infinite Scale, OpenCloud, and Azure with Microsoft Entra ID.** This differs from Cyberduck, which brings its own clients along.

> **How far this is verified.** The steps, redirect URIs and scopes were compared with the source code of UploadDuck and with the public documentation of the vendors in December 2026. Nobody has logged in to the real services with UploadDuck yet. Where the vendor's documentation leaves something open, the section says so.

## Overview

| Service | Preference prefix | Redirect URI to register | Client secret | Who can register |
| --- | --- | --- | --- | --- |
| [Google Drive](#google-drive-and-google-cloud-storage) | `googledrive` | none | yes | you |
| [Google Cloud Storage](#google-drive-and-google-cloud-storage) | `googlestorage` | none | yes | you |
| [Microsoft OneDrive](#microsoft-onedrive-and-sharepoint) | `onedrive` | `http://localhost/callback` | no | you |
| [Microsoft SharePoint](#microsoft-onedrive-and-sharepoint) | `sharepoint` | `http://localhost/callback` | no | you |
| [Microsoft SharePoint Site](#microsoft-onedrive-and-sharepoint) | `sharepoint-site` | `http://localhost/callback` | no | you |
| [Azure Blob Storage with Entra ID](#azure-blob-storage-with-microsoft-entra-id) | `azure-entra` | `http://localhost/callback` | no | you |
| [Dropbox](#dropbox) | `dropbox` | `http://localhost:38927/callback` | no | you |
| [Box](#box) | `box` | `http://127.0.0.1/callback` | yes | you |
| [DRACOON](#dracoon) | `dracoon` | `x-uploadduck-action:oauth` | as registered | configuration manager of the server |
| [pCloud](#pcloud) | `pcloud` | `http://127.0.0.1:38927/callback` | yes | you |
| [Storegate](#storegate) | `storegate` | `http://localhost:38927/callback` | as issued | Storegate |
| [DeepBox](#deepbox) | `deepbox` | `http://localhost/callback` | as issued | DeepCloud |
| [ownCloud Infinite Scale](#owncloud-infinite-scale-and-opencloud) | `owncloud-ocis` | `http://127.0.0.1/` | no | administrator of the server |
| [OpenCloud](#owncloud-infinite-scale-and-opencloud) | `owncloud-opencloud` | `http://127.0.0.1/` | no | administrator of the server |
| [Amazon S3 with OpenID Connect](#amazon-s3-with-openid-connect) | `s3-s3-oidc-entra`, `s3-s3-oidc-google` | depends on the provider | depends on the provider | you, plus an administrator of the AWS account |

No client is needed for FTP, SFTP, WebDAV, SMB, iRODS, Nextcloud and ownCloud 10 (app password), Backblaze B2, OpenStack Swift, Files.com, for S3 with access keys, and for the AWS logins *IAM Identity Center* and *AWS Console Sign-In*. Three of the services above also have a login without a client: [Google Cloud Storage](#service-account-instead-of-a-client) (service account), [DRACOON](#dracoon) and [pCloud](#pcloud) (password).

## Entering the client in UploadDuck

1. Open **Edit > Preferences** and choose the page **OAuth Clients**.
2. Select the service. The page shows the redirect address, short instructions and a button that opens the registration page of the vendor. Services from connection profiles appear here after you have enabled them on the page **Profiles**.
3. Paste the client ID, and the client secret if the table above says that there is one. Leave the secret empty otherwise.

If you connect without having done this, UploadDuck asks for the client ID and the secret and offers to save them.

The values are ordinary preferences: `<prefix>.oauth.clientid` and `<prefix>.oauth.clientsecret`, for example `dropbox.oauth.clientid`. They are stored **unencrypted** in `preferences.json` in the [application folder](installation.md#files-and-folders). The tokens that you get by logging in are kept in the credential store of the operating system.

The prefix of a connection profile is `<protocol>-<vendor>`, for example `owncloud-opencloud`. If there is no client under it, UploadDuck uses the one of the plain protocol, here `owncloud`.

The command line client uses the same preferences. For a single run, set an environment variable with the name of the preference; see [Command line](cli.md#preferences).

### Redirect URIs

After the login the browser goes to the *redirect URI*, where UploadDuck waits for the answer.

- `http://localhost/...` and `http://127.0.0.1/...` lead to your own computer. UploadDuck opens a port there for the duration of the login. Register the address exactly as in the table: these services ignore the port, and UploadDuck uses any free one. `localhost` and `127.0.0.1` are not interchangeable.
- An address with port `38927` (Dropbox, pCloud, Storegate) has to match literally, so UploadDuck cannot use another port; see [below](#port-38927-is-used-by-another-application).
- `x-uploadduck-action:oauth` (DRACOON) is opened by the operating system with the installed application.

## Google Drive and Google Cloud Storage

Both services are registered in the same place, and one client can serve both. Enter it twice then, under Google Drive and under Google Cloud Storage.

1. Open the [Google Cloud console](https://console.cloud.google.com/) and create a project, or select one.
2. Under **APIs & Services > Library** enable the **Google Drive API** for Google Drive, the **Google Cloud Storage JSON API** for Cloud Storage.
3. Open **Google Auth platform**. If it is not configured yet, choose **Get started** and enter an application name and your e-mail address. As audience choose **Internal** if you have a Google Workspace organisation and only its members will log in, **External** otherwise.
4. With the audience *External*: on the page **Audience**, add your Google account under **Test users**.
5. On the page **Data Access** add the scopes:
   - Google Drive: `https://www.googleapis.com/auth/drive`
   - Google Cloud Storage: `https://www.googleapis.com/auth/devstorage.full_control`
6. On the page **Clients** choose **Create client**, then the application type **Desktop app**. There is no redirect URI to enter; desktop clients accept `http://127.0.0.1` with every port.
7. Copy the client ID **and** the client secret, or download the file. Google does not show the secret again later.

**You have to log in again every seven days** as long as the publishing status on the page *Audience* is *Testing*: Google ends the authorisation of test users after that time. This does not happen with the audience *Internal*. With *External* you can change the status with **Publish app**; Google may then require a verification, because access to all files in Drive is a *restricted* scope.

Google Workspace administrators can forbid applications that they have not approved. In this case ask your administrator to allow the client ID.

### Service account instead of a client

Google Cloud Storage also accepts a service account. Create a JSON key for it in the Google Cloud console under **IAM & Admin > Service Accounts** and select the file as **Private Key** in the connection window under **More Options**. No OAuth client is needed then.

Sources: [OAuth 2.0 for desktop apps](https://developers.google.com/identity/protocols/oauth2/native-app), [create credentials](https://developers.google.com/workspace/guides/create-credentials), [audience and test users](https://support.google.com/cloud/answer/15549945), [scopes of Cloud Storage](https://docs.cloud.google.com/storage/docs/oauth-scopes)

## Microsoft OneDrive and SharePoint

One registration can serve OneDrive, SharePoint, SharePoint Site and Azure Blob Storage. Enter its ID under each of them. *SharePoint Site* is a profile for sites that SharePoint does not list; you enable it on the page **Profiles**.

1. Sign in to the [Microsoft Entra admin center](https://entra.microsoft.com/) and open **Entra ID > App registrations > New registration**.
2. Choose a name. Under **Supported account types** choose **Any Entra ID Tenant + Personal Microsoft accounts**. UploadDuck logs in at the address that is common to all accounts, and Microsoft rejects registrations for a single tenant there.
3. Open **Authentication**, add a redirect URI for the platform **Mobile and desktop applications** and enter this custom address: `http://localhost/callback`. Do not choose the platform *Web* or *Single-page application*.
4. Open **API permissions > Add a permission > Microsoft Graph > Delegated permissions** and add:

   | Permission | OneDrive | SharePoint | SharePoint Site |
   | --- | --- | --- | --- |
   | `Files.ReadWrite.All` | yes | yes | yes |
   | `Sites.ReadWrite.All` | | yes | yes |
   | `GroupMember.Read.All` | | only for groups, see below | |
   | `User.Read` | yes | yes | yes |
   | `offline_access` | yes | yes | yes |

5. Copy the **Application (client) ID** from the overview page. Create no client secret and leave the field empty in UploadDuck: Microsoft refuses secrets from desktop applications.

**Groups:** SharePoint can also show the libraries of your Microsoft 365 groups. Set the option `sharepoint.groups.enable` to `true` on the page **Advanced**. UploadDuck then requests the permission `GroupMember.Read.All`, which an administrator of the tenant has to agree to with **Grant admin consent**.

To use a registration for a single tenant, [make a connection profile](#connection-profile-with-other-addresses) with the addresses of your tenant.

**Microsoft 365 operated by 21Vianet (China)** is a separate cloud with registrations of its own. Enable the profile *Microsoft 365 China (21Vianet)* and register the client in the portal of that cloud. The prefix for a client that only this profile uses is `onedrive-china`.

Sources: [register an application](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app), [add a redirect URI](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-redirect-uri), [localhost exceptions](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url#localhost-exceptions), [Graph permissions](https://learn.microsoft.com/en-us/graph/permissions-reference)

## Azure Blob Storage with Microsoft Entra ID

This is for the protocol *Microsoft Azure Blob Storage (Microsoft Entra ID)*. Access keys and shared access signatures need no client.

1. Register an application as described for [OneDrive](#microsoft-onedrive-and-sharepoint), with the same redirect URI `http://localhost/callback`. A registration for a single tenant is sufficient here if the storage account belongs to that tenant, because UploadDuck asks the storage account for its tenant.
2. Under **API permissions** add **Azure Storage > Delegated permissions > user_impersonation**. UploadDuck requests the scopes `https://storage.azure.com/user_impersonation` and `offline_access`.
3. Give your user a role for the data in the storage account, under **Access Control (IAM)**: *Storage Blob Data Contributor* to read and write, *Storage Blob Data Reader* to read only. Being the owner of the account is not enough.
4. Enter the client ID under *Microsoft Azure Blob Storage (Microsoft Entra ID)*, without a secret.

Sources: [authorise with Microsoft Entra ID](https://learn.microsoft.com/en-us/rest/api/storageservices/authorize-with-azure-active-directory), [roles for blob data](https://learn.microsoft.com/en-us/azure/storage/blobs/assign-azure-role-data-access)

## Dropbox

1. Open the [Dropbox developer console](https://www.dropbox.com/developers/console/apps) and create an app with **scoped access** and the access type **Full Dropbox**. With *App folder* you would only see one folder.
2. On the tab **Permissions** tick the following scopes and submit the change:

   | Scope | Used for |
   | --- | --- |
   | `account_info.read` | account name and storage space |
   | `files.metadata.read` | listing files |
   | `files.content.read` | downloading |
   | `files.content.write` | uploading, moving, deleting |
   | `sharing.read`, `sharing.write` | shared links |
   | `file_requests.read`, `file_requests.write` | file requests |

3. On the tab **Settings** add this redirect URI: `http://localhost:38927/callback`. Dropbox compares it literally, including the port.
4. Copy the **App key** from the same tab. This is the client ID. Leave the client secret empty.

A new app only works with your own Dropbox account. For other accounts choose **Enable additional users** on the tab *Settings*. If you change the permissions later, log in again: existing tokens keep the old ones.

Sources: [OAuth guide](https://docs.dropboxapi.com/dropbox-api/docs/oauth), [authorisation](https://docs.dropboxapi.com/dropbox-api/docs/get-started/authorization), [developer guide](https://docs.dropboxapi.com/dropbox-api/docs/developer-resources/developer-guide)

## Box

1. Open the [Box developer console](https://app.box.com/developers/console), choose **New App** and then the app type **User** (OAuth 2.0). The type cannot be changed later.
2. In the configuration of the app add this redirect URI: `http://127.0.0.1/callback`. Box ignores the port of loopback addresses, everything else has to match.
3. Under **Application Scopes** enable **Read and write all files and folders stored in Box** (`root_readwrite`). UploadDuck sends no scopes; Box grants what is enabled here.
4. Copy the client ID **and** the client secret.

In a company, an administrator may have to approve the app in the Box admin console.

Sources: [setup with OAuth 2.0](https://developer.box.com/guides/authentication/oauth2/oauth2-setup), [scopes](https://developer.box.com/guides/api-calls/permissions-and-errors/scopes)

## DRACOON

Applications are registered on each DRACOON server, by a user with the role *configuration manager*.

1. In the DRACOON web app open **Settings > Apps > My Apps** and choose **Add**.
2. Enter a name, for example *UploadDuck*. DRACOON suggests a client ID and a client secret.
3. As **grant type** select `authorization_code`.
4. As **redirect URI** enter `x-uploadduck-action:oauth`.
5. Save, and enter the client ID and the client secret under **DRACOON** in UploadDuck.

DRACOON's documentation does not say whether it accepts a redirect URI without a host name. If the server refuses it, register `http://127.0.0.1:38927/callback` and set the preference `dracoon.oauth.redirecturi` to the same text on the page **Advanced**. This also makes the login easier for the command line client, which otherwise asks you to copy the address from the browser.

**Without a client:** the profile *DRACOON (Email Address)* logs in with e-mail address and password. It only works if *DRACOON Legacy Scripting Support* is enabled on the server under **Settings > Apps**, and not for users of an OpenID Connect provider.

Source: [Settings: Apps](https://cloud.support.dracoon.com/hc/en-us/articles/360018137839-Settings-Apps-incl-OAuth-app-registration)

## pCloud

**Without a client:** enter your e-mail address and password in the connection window. This is the simplest way.

With a client, leave the user name empty:

1. Open [My applications](https://docs.pcloud.com/my_apps/) in the developer documentation of pCloud, log in, and create an application with access to all files.
2. In its settings add this redirect URI: `http://127.0.0.1:38927/callback`. Enter it literally, including the port: pCloud's documentation does not say that other ports are accepted.
3. Copy the app key (client ID) and the app secret (client secret).

Source: [authorize](https://docs.pcloud.com/methods/oauth_2.0/authorize.html)

## Storegate

Storegate has no public page for registering applications. Ask the support of Storegate for a client and give them this information:

- authorisation code flow with PKCE (S256) for a desktop application
- redirect URI: `http://localhost:38927/callback`
- scopes: `openid`, `api4`, `api4.settings`, `offline_access`

Enter the client ID, and the client secret if you get one. There is no public documentation this section could be compared with.

## DeepBox

DeepCloud issues clients during the onboarding for its API; see [Getting started](https://apidocs.deepcloud.swiss/deepbox/getting-started/). Ask for a client with these properties:

- authorisation code flow with PKCE (S256) for a desktop application, on `deepcloud.swiss`
- redirect URI: `http://localhost/callback`, with any port
- scope: `openid`

Enter the client ID, and the client secret if you get one. DeepCloud's public documentation describes only that an access token is needed, not how applications get a client.

## ownCloud Infinite Scale and OpenCloud

The administrator of the server registers UploadDuck. Both servers contain the same identity provider. Users enable the profile *ownCloud Infinite Scale (OpenID Connect)* or *OpenCloud (OpenID Connect)* under **Preferences > Profiles**.

With the built-in identity provider, add a client to the section `idp` of the configuration file (`ocis.yaml` or `opencloud.yaml`):

```yaml
idp:
  clients:
    # The list replaces the built-in one. Repeat the standard clients (web, desktop, Android, iOS) here.
    - id: UploadDuck
      name: UploadDuck
      trusted: false
      secret: ""
      redirect_uris:
        - http://127.0.0.1/
      origins: []
      application_type: native
```

The identity provider ignores the port. OpenCloud's documentation shows the entries of the [standard clients](https://docs.opencloud.eu/docs/dev/server/services/idp/information). Restart the server afterwards.

With another identity provider such as Keycloak, create a public client with the authorisation code flow and PKCE and the redirect URI `http://127.0.0.1/`. UploadDuck requests the scopes `openid`, `offline_access`, `email` and `profile` and reads the addresses from the server.

Users enter the client ID (`UploadDuck` in the example) on the page **OAuth Clients**, where each of the two profiles has an entry of its own once it is enabled.

## Amazon S3 with OpenID Connect

UploadDuck can log in at an OpenID Connect provider and exchange the token for temporary AWS credentials (`AssumeRoleWithWebIdentity`). Two profiles are included, which you enable under **Preferences > Profiles**.

**Client.** Register it with the provider:

| Profile | Register as | Redirect URI | Scopes | Prefix |
| --- | --- | --- | --- | --- |
| *AWS S3+STS (Google OpenID Connect)* | [Google](#google-drive-and-google-cloud-storage), type *Desktop app*, no API needed | none | `openid`, `email`, `profile` | `s3-s3-oidc-google` |
| *AWS S3+STS (Microsoft Entra ID)* | [Microsoft](#microsoft-onedrive-and-sharepoint), platform *Mobile and desktop applications*, not for a single tenant | `http://localhost/callback` | `openid`, `profile`, `offline_access` | `s3-s3-oidc-entra` |

Each profile has an entry of its own on the page **OAuth Clients** once it is enabled.

**AWS account.** An administrator does this in the IAM console:

1. For Microsoft Entra ID: under **Identity providers** add a provider of the type *OpenID Connect* with the provider URL `https://login.microsoftonline.com/<tenant ID>/v2.0` and the client ID as *audience*. Google is built into AWS and must not be added.
2. Create a role for *web identity* with this provider and audience, and attach a policy with the permissions for your buckets. Restrict the trust policy to your users, for example with a condition on `sub`. Otherwise everybody with an account at the provider can use the role.
3. Enter the ARN of the role as **Role ARN** in the bookmark. UploadDuck asks for it otherwise.

Source: [create an OpenID Connect provider in IAM](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_providers_create_oidc.html)

## Connection profile with other addresses

A connection profile replaces the addresses, scopes or the client of a protocol. You need one for a registration in a single Microsoft tenant, or for S3 with another OpenID Connect provider. Save this text as a file with the extension `.cyberduckprofile`, adapt it, and add it under **Preferences > Profiles** with **Install from File**.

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

For S3, use the protocol `s3` and add `OAuth Redirect Url`, the list `Scopes`, and `Role Configurable` with the value `<true/>`. `STS Endpoint` is only necessary for S3 servers other than Amazon's.

## If the login fails

| Message | Reason |
| --- | --- |
| Redirect URI mismatch, `redirect_uri_mismatch`, `AADSTS50011` | The redirect URI is not registered exactly as in the overview, or for the wrong platform. |
| `invalid_client`, `unauthorized_client` | The client ID or secret is wrong or incomplete, or a secret is entered for a client that has none. |
| `access_denied`, "app is blocked", "not verified" | Your account is no test user of the app, or your organisation has to approve it. |
| *Port 38927 is needed to sign in but is used by another application* | See [the next section](#port-38927-is-used-by-another-application). |
| You have to log in again every week | Google app with the status *Testing*, see [above](#google-drive-and-google-cloud-storage). |
| Listing works, sharing or uploading does not | A scope or permission is missing in the registration. Add it and log in again. |

**View > Toggle Log Drawer** shows the requests of the connection. Tokens and secrets are left out there.

### Port 38927 is used by another application

This concerns Dropbox, pCloud and Storegate. If the port is taken, the browser does not open. Instead, UploadDuck shows the error *Port 38927 is needed to sign in but is used by another application*. The login has not started at this point.

Often it is UploadDuck itself: a second window or `uduck` that is still waiting for a login. Finish or cancel that login. Otherwise find the program, close it and connect again:

- Windows: `netstat -ano | findstr :38927` shows its process ID in the last column. The Task Manager lists the IDs on the page *Details*.
- macOS and Linux: `lsof -i :38927`

The port is only needed while you log in in the browser. Once you are logged in, UploadDuck renews the tokens without it.
