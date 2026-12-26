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

## Addresses

- `sftp://user@example.net/folder/file`: protocols with a server of your own.
- `s3:/bucket/folder/file`, `dropbox:/folder/file`: services with a fixed server. A single slash is enough.
- A path that ends with `/` is a folder. `/~/` is the home folder of the user on the server.
- `--download` and `--delete` accept the wildcards `*` and `?` in remote names. Quote the address, so that the shell does not replace them. Write `%2A` and `%3F` for a `*` or `?` that is part of a name.
- A source folder that ends with `/` stands for its contents, without `/` for the folder itself.

If there is a bookmark for the server and the user, its settings are used, for example the private key.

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
| `-y`, `--assumeyes` | Answers questions with yes. Never accepts a changed host key |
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

Services with a login in the browser need a person once: run a command in a terminal, or connect with the desktop application, as the same user of the computer. The login is kept for later runs. The services also need a [client ID](oauth.md).

Without a terminal `uduck` never waits for an answer. It ends with an error that names the missing option.

- **Unknown SFTP servers:** add the key of the server to `~/.ssh/known_hosts` beforehand. `--assumeyes` accepts every unknown server, and also invalid certificates; use it only in networks that you trust.
- **Existing files:** choose an action with `--existing`.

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

Results go to standard output, messages to standard error.
