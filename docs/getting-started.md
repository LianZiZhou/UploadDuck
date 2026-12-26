# First connection

[简体中文](zh-CN/getting-started.md)

## Connecting to a server

1. Choose **File > Open Connection** (`Ctrl+O`, on a Mac `Cmd+O`).
2. Select the protocol in the list at the top. Your provider can tell you which one it uses.
3. Enter the server name, the user name and the password. You can also paste a complete address such as `sftp://user@example.net/folder/` into the field **Server**; the other fields are then filled in.
4. **More Options** contains the private key, the client certificate, the initial path, the character set and other settings, depending on the protocol.
5. Choose **Connect**.

**Quick Connect** in the toolbar takes an address without opening a window.

### Unknown servers

- **SFTP:** the first time, UploadDuck shows the fingerprint of the server's key. Compare it with the one from your provider before you accept it. Accepted keys are stored in `~/.ssh/known_hosts`, together with those of OpenSSH. If the key of a known server has changed, you get a warning: ask the administrator, because somebody may be intercepting the connection.
- **Encrypted connections with a certificate** (FTP-SSL, HTTPS): you are asked when the certificate is not valid. Accept it only if you know why, for example on a test server of your own.
- **FTP without encryption** sends the password in the clear. UploadDuck warns you before it does. Use SFTP or FTP-SSL if the server offers them.

### Cloud services

Google Drive, OneDrive, SharePoint, Dropbox, Box, DRACOON and some others open your web browser for the login. They need a client ID that you register yourself once; see [Your own OAuth clients](oauth.md).

For Nextcloud and ownCloud 10, create an *app password* in the security settings of your account and use it instead of your normal password. GMX, WEB.DE and mail.com also require a password for the application.

A provider that is not in the list may have a connection profile. **Edit > Preferences > Profiles** lists the included profiles, among them many S3, WebDAV and OpenStack Swift providers, and installs `.cyberduckprofile` files.

## Bookmarks

**Bookmark > New Bookmark** (`Ctrl+Shift+B`) saves the current connection. **Bookmark > Toggle Bookmarks** switches between the files and the list of bookmarks; a double click connects.

**Bookmark > Import** takes over the servers of Cyberduck, FileZilla, WinSCP, PuTTY, OpenSSH, Total Commander and other programs that it finds on your computer. Bookmarks are `.duck` files, which you can exchange with Cyberduck.

## Transferring files

- **Download:** drag files out of the window, or choose **File > Download**.
- **Upload:** drag files into the window, or choose **File > Upload**.
- **Synchronize:** select a folder and choose **File > Synchronize**. A preview shows what will be transferred before anything happens.
- **Edit:** **File > Edit** opens a file in an editor and uploads it after every save.

**Window > Transfers** shows running and finished transfers and continues interrupted ones. If a file exists already, UploadDuck asks what to do; you can set a rule under **Edit > Preferences > Transfers**.

## Encrypted vaults

**File > New Encrypted Vault** creates a folder in the format of Cryptomator. Names and contents are encrypted on your computer before the upload. There is no way to recover a forgotten passphrase.

UploadDuck detects vaults when you open their folder and asks for the passphrase.

## When something does not work

1. **View > Toggle Log Drawer** (`Ctrl+L`) shows what UploadDuck and the server say to each other. Passwords and tokens are left out.
2. **Help > Show Log File** opens the log of the application.
3. Check the page of your protocol in [Protocols](protocols.md): it says what is supported and how far it has been tested.
