# Installation

[简体中文](zh-CN/installation.md)

There is no published release yet. Until then, [build the packages yourself](building.md); the file names below are those that the build produces. `<version>` stands for the version, such as `1.2.0`.

## Windows

Windows 10 or later, x64 or Arm64.

| File | Use |
| --- | --- |
| `UploadDuck-Setup-<version>-<arch>.exe` | Installer. It asks whether to install for you or for all users. |
| `UploadDuck-Portable-<version>-<arch>.exe` | Runs without installation. |
| `UploadDuck-<version>-win-<arch>.zip` | For unpacking into a folder of your choice. |

Packages that are not signed cause a warning about an unknown publisher (SmartScreen). Compare the SHA-256 checksum of the file with `SHA256SUMS.txt` of the release before you go on.

## macOS

Open `UploadDuck-<version>-mac-<arch>.dmg` and drag UploadDuck to the *Applications* folder. `arm64` is for Macs with Apple silicon, `x64` for those with an Intel processor.

macOS blocks applications that Apple has not notarised when you open them for the first time. If the release says that it is not notarised and you trust it, allow it under **System Settings > Privacy & Security**.

## Linux

| File | Use |
| --- | --- |
| `uploadduck_<version>_<arch>.deb` | Debian, Ubuntu and others: `sudo apt install ./<file>` |
| `uploadduck-<version>.<arch>.rpm` | Fedora, openSUSE and others: `sudo dnf install ./<file>` |
| `UploadDuck-<version>.AppImage` | Runs without installation, after `chmod +x <file>` |
| `uploadduck-<version>.tar.gz` | For unpacking into a folder of your choice |

Passwords are kept in the keyring of the desktop (*Secret Service*: GNOME Keyring, KWallet or KeePassXC). Without one, UploadDuck forgets them when it ends.

## Command line client

`uduck` is part of every package. The deb and rpm packages install it as `/usr/bin/uduck`. Elsewhere, add its folder to `PATH` or create a link:

- Windows: `resources\bin` in the program folder contains `uduck.exe`.
- macOS: `sudo ln -s /Applications/UploadDuck.app/Contents/Resources/bin/uduck /usr/local/bin/uduck`
- Linux, unpacked archive: `resources/bin/uduck`

See [Command line](cli.md).

## Updates

UploadDuck looks once a day for a new version among the [releases on GitHub](https://github.com/LianZiZhou/UploadDuck/releases), and tells you when there is one. Nothing is downloaded before you ask for it. **Help > Check for Update** looks at once. In **Edit > Preferences > Update** you can switch the daily check off, and choose test versions.

| Package | New version |
| --- | --- |
| Windows installer, AppImage, deb, rpm | **Install and Restart** downloads and installs it. |
| Portable version, `.zip`, `.tar.gz` | **Download** opens the page of the release. Replace the files yourself. |
| macOS | The same as the installer if the application is signed with a certificate of Apple, otherwise **Download**. |

The check sends nothing about you or your servers. As with every request, GitHub sees your IP address.

## Files and folders

| | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Settings, bookmarks, connection profiles | `%APPDATA%\UploadDuck` | `~/Library/Application Support/UploadDuck` | `~/.config/uploadduck` |
| Log files | `%APPDATA%\UploadDuck\Logs` | `~/Library/Logs/UploadDuck` | `~/.local/state/uploadduck/logs` |

Linux uses `XDG_CONFIG_HOME` and `XDG_STATE_HOME` when they are set. The environment variable `UPLOADDUCK_HOME` puts everything into one folder of your choice, for example on a USB drive. Passwords stay in the credential store of the operating system in any case.

If the application crashes because of an error in native code, it keeps a report in the folder `Crashes` inside the folder for log files. When it starts, it deletes all but the three newest reports, and those older than 30 days. Reports are never uploaded. **A report holds parts of the memory and may contain passwords**, so think twice before you give one to somebody. `uduck` writes no such reports.

The folder with the settings contains `preferences.json`, and `Bookmarks`, `History` and `Profiles` with one file per entry. To move to another computer, copy it while UploadDuck is not running, and enter the passwords again.

Uninstalling leaves this folder in place. Delete it yourself if you no longer need it.
