# Command line

[简体中文](zh-CN/cli.md)

`uduck` transfers and manages files from scripts and terminals. It shares preferences, bookmarks, connection profiles, known hosts and saved passwords with the desktop application. [Installation](installation.md#command-line-client) says where to find it. `uduck --help` lists all options, protocols and exit codes.

```sh
uduck --list sftp://user@example.net/~/
uduck --upload sftp://user@example.net/~/backup/ report.pdf
uduck --download sftp://user@example.net/~/backup/report.pdf ~/Downloads/
```

## Commands

| Command | |
| --- | --- |
| `-l`, `--list <url>` | Lists a remote folder |
| `-L`, `--longlist <url>` | Lists with permissions, size and modification date |
| `-d`, `--download <url> [<file or folder>]` | Downloads, normally to the current folder |
| `--upload <url> <file or folder>...` | Uploads files and folders |
| `--synchronize <url> <folder>` | Synchronizes a remote and a local folder |
| `-c`, `--copy <url> <url>` | Copies on one server or between two servers |
| `--move <url> <url>` | Renames or moves on one server |
| `-D`, `--delete <url>` | Deletes a file, or a folder with its contents |
| `--mkdir <url>` | Creates a folder |
| `--touch <url>` | Creates an empty file |
| `--edit <url>` | Edits a file with a local application and uploads it after every save |
| `--purge <url>` | Invalidates files in the content delivery network |

With `--copy` and `--move` the target includes the file name.

**Moving.** `--move` replaces a file only by a file. If the target is an existing folder, or if a folder would replace a file, nothing is moved and the exit code is 1, also with `--existing overwrite`.

**Synchronizing.** `--synchronize` never deletes files. If files still differ at the end, it lists their names and ends with exit code 1. This concerns files with the same date and different contents, a file on one side and a folder with the same name on the other, and symbolic links. With `--existing download` the remote folder has to exist, with `--existing upload` the local one; otherwise the exit code is 5.

**Files with the same name.** If several files with the same name go into one folder, all but the first get a number. A message says so.

**Vaults.** Files that leave a vault with `--copy` or `--move` are stored decrypted, and only after a person has agreed to it in a terminal. In scripts, use `--download` and `--upload` instead.

**Vaults without detection.** If the preference `cryptomator.vault.autodetect` or `cryptomator.enable` is `false`, `uduck` treats a vault like any other folder and shows its encrypted files. `--delete` and `--move` then change these files directly and without a warning. Without its folder `d` (in old vaults also `m`) the contents of a vault are lost, and without `vault.cryptomator`, `masterkey.cryptomator` or `vault.uvf` it cannot be opened. Only move or delete the complete folder of the vault.

## Addresses

- `sftp://user@example.net/folder/file`: protocols with a server of your own.
- `s3:/bucket/folder/file`, `dropbox:/folder/file`: services with a fixed server. A single slash is enough.
- A path that ends with `/` is a folder. `/~/` is the home folder of the user on the server.
- `--download` and `--delete` accept the wildcards `*` and `?` in remote names. Quote the address, so that the shell does not replace them. Write `%2A` and `%3F` for a `*` or `?` that is part of a name.
- A source folder that ends with `/` stands for its contents, without `/` for the folder itself.

If there is a bookmark for the server and the user, its settings are used, for example the private key.

Windows PowerShell 5.1 damages arguments that contain quotation marks, or that contain spaces and end with a backslash. Write `%22` for `"` and `%5C` for `\` in addresses there.

## Options

| Option | |
| --- | --- |
| `-e`, `--existing <action>` | What to do with files that exist at the target, see below |
| `-u`, `--username <name>` | User name or access key for addresses without one, `anonymous` for none |
| `-p`, `--password <password>` | Password or secret key. **Other users of the computer can see it.** |
| `--password-stdin` | Reads the password from standard input |
| `-i`, `--identity <file>` | Private key for SFTP, or client certificate |
| `--profile <file>` | Uses a connection profile that is not installed |
| `--vault <path>` | Unlocks the Cryptomator vault in this remote folder |
| `--region <region>` | Region of the storage service |
| `--application <path>` | Editor for `--edit` |
| `--parallel [<connections>]` | Number of connections for transfers |
| `--throttle <bytes>` | Limits the bandwidth, in bytes per second |
| `-r`, `--retry [<count>]` | Repeats requests that failed because of the network |
| `--nokeychain` | Neither saves passwords nor uses saved ones |
| `-y`, `--assumeyes` | Answers questions with yes. Never accepts a changed host key or certificate |
| `-q`, `--quiet` | No progress messages |
| `-v`, `--verbose` | Prints the protocol transcript |
| `--debug` | Prints what the program does. The environment variable `logging` with `debug`, `info`, `warn` or `error` sets another level |
| `-V`, `--version` | Prints the version |
| `-h`, `--help` | Prints the help |

Actions for `--existing`:

| Action | |
| --- | --- |
| `overwrite` | Replaces existing files. Those on this computer are not moved to the trash |
| `resume` | Appends to existing files that are smaller, skips those of the same size |
| `rename` | Adds a date to the name of the transferred file |
| `rename-existing` | Adds a date to the name of the existing file |
| `compare` | Replaces only files that are older and differ |
| `skip` | Keeps existing files |
| `cancel` | Transfers nothing if a file exists |

With `--synchronize` the actions are `upload`, `download`, `mirror` (both directions, the newer file wins), `overwrite` (the direction set in the preferences) and `cancel`.

## Passwords and logins

In scripts, pass passwords in environment variables, which other users cannot see:

| Variable | |
| --- | --- |
| `UDUCK_PASSWORD` | Password of the server |
| `UDUCK_TARGET_PASSWORD` | Password of the second server of `--copy` |
| `UDUCK_PASSPHRASE` | Passphrase of the private key |
| `UDUCK_VAULT_PASSPHRASE` | Passphrase of the vault |

The first of these that exists is used: the address, `--password`, `--password-stdin` (one line), `UDUCK_PASSWORD`, a saved password, a question. With `--copy` between two servers, a password from one of these options belongs to one server only and is never sent to the other:

- If `UDUCK_TARGET_PASSWORD` is set, it is for the second server, and the others are for the first.
- Otherwise they are for the server whose user name `--username` gives, or for the first one. With a `file:` address on one side they are for the other side.

Services with a login in the browser need a person once: run a command in a terminal, or connect with the desktop application, as the same user of the computer. `uduck` opens the browser (`BROWSER` chooses another one) and also prints the address. The login is kept for later runs. With DRACOON you copy an address from the browser to the terminal. The services also need a [client ID](oauth.md).

### Scripts without a terminal

Without a terminal `uduck` never waits for an answer. It ends with an error that names the missing option: exit code 4 for a missing password or code, 1 for existing files without `--existing`.

- **Unknown SFTP servers:** add the key of the server to `~/.ssh/known_hosts` beforehand.
- **Existing files and synchronization:** choose an action with `--existing`.
- **FTP, WebDAV and iRODS without encryption:** `uduck` asks before it sends the password. If you accept the risk, set the preference `connection.unsecure.warning` to `false`.
- **Access keys of the AWS command line at other servers:** if a bookmark or profile uses them and the server does not belong to Amazon, only a person can agree. In scripts, pass the access key yourself with `--username` and `UDUCK_PASSWORD`.

`--assumeyes` answers these questions with yes, except the last one. It trusts unknown servers and remembers their keys, accepts an invalid certificate unless another one was accepted for this server before, sends passwords without encryption, overwrites files, and saves passwords. Use it only in networks that you trust. It never accepts a changed host key or certificate, and some risky questions are left to a person.

### Interrupted transfers

The same command continues an interrupted download. For an upload add `--existing resume`, but **not with SFTP for now**: because of a defect the file can be damaged without an error message. Use `--existing overwrite` there. [Known limits](known-limits.md#interrupted-transfers) says what an interruption leaves on the server.

### Editor

`--edit` uses `--application`, otherwise the program in `VISUAL` or `EDITOR`, otherwise the application of the system for this kind of file. In the last case press Enter in the terminal when you have finished.

## Preferences

Every preference can be set for one run with an environment variable of its name:

```sh
env "s3.default.storageclass=STANDARD_IA" uduck --upload s3:/bucket/ file        # Linux, macOS
```

```powershell
${env:s3.default.storageclass} = 'STANDARD_IA'; uduck --upload s3:/bucket/ file   # PowerShell
```

Where names with dots are not possible, write `UPLOADDUCK_` and the name in capital letters with underscores: `UPLOADDUCK_S3_DEFAULT_STORAGECLASS`. The page **Advanced** of the preferences lists all names.

## Exit codes

| Code | |
| --- | --- |
| 0 | Everything succeeded |
| 1 | Something failed, or files were not transferred |
| 2 | Wrong arguments |
| 3 | The server cannot be reached |
| 4 | The login failed, or the server is not trusted |
| 5 | A file or folder does not exist |
| 130 | Interrupted with Ctrl+C |
| 143 | Terminated |

Results go to standard output, one name per line, and messages to standard error. A line break in a name is printed as `\u000a`, so that one file cannot look like two. The file `uduck.log` in the [folder for log files](installation.md#files-and-folders) contains more.

## Differences from duck

If you know `duck`, the command line client of Cyberduck:

- `--list` marks folders with `/` at the end.
- A source folder without `/` at the end keeps its name at the target; with `/` only its contents are transferred.
- Transfers use one connection unless you give `--parallel`.
- `--delete` with a wildcard deletes folders only if the pattern ends with `/`.
- `--nokeychain` also ignores passwords that are saved already.
- `--password-stdin` and the variables `UDUCK_...` are new.
- Long options can be abbreviated as long as they are unambiguous: `--user` for `--username`.
