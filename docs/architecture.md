# Architecture

[简体中文](zh-CN/architecture.md)

UploadDuck is an Electron application in TypeScript. This page is an overview for contributors. The rules for code and tests are in [AGENTS.md](../AGENTS.md).

## Processes

```text
 windows (sandboxed pages)            src/ui
     │  │
     │  └── shell: menus, dialogs, clipboard ── main process      src/main, src/preload
     │                                              │ starts
     └───── engine: sessions, files, transfers ── engine process  src/engine, src/core, src/protocols

 uduck, the command line client ── src/cli ── uses src/core and src/protocols directly
```

- **Main process** (`src/main`): windows, menus, native dialogs, notifications, updates, and everything that the operating system opens: files, addresses, OAuth redirects.
- **Engine** (`src/engine`): a utility process of Electron. It holds all connections, so that a slow server or a large folder never blocks a window. It has no user interface; it sends questions such as "accept this host key?" to a window and waits for the answer.
- **Windows** (`src/ui`): React pages in a sandbox, without access to Node.js. They get two typed interfaces through the preload script: `window.duck.shell` for the main process and `window.duck.engine` for the engine. The methods and events are declared in `src/shared/api.ts`; only plain data crosses the border.

## Folders

| Folder | Content |
| --- | --- |
| `src/core/contracts` | Interfaces of everything. Start reading here: `item.ts`, `host.ts`, `session.ts`, `context.ts`, `services.ts` |
| `src/core` | One folder per service: credentials, preferences, bookmarks, connection profiles, transfers, vaults, editor, proxy, ... and the foundation in `net`, `session` and `util` |
| `src/protocols/<name>` | One folder per protocol |
| `src/engine`, `src/main`, `src/preload` | The processes described above |
| `src/ui/kit` | Controls with the look of Windows in the 1990s |
| `src/ui/windows/<name>` | One folder per window |
| `src/shared` | Interfaces between the processes, commands and menus, default preferences, translation |
| `src/locales` | Translations of the user interface |
| `src/cli` | `uduck` |
| `resources/profiles` | Included connection profiles |
| `test` | Tests, in the same structure as `src` |

## Sessions and features

A protocol is a `ProtocolModule`: descriptors and a function that creates a `Session`.

- The **descriptor** (`ProtocolDescriptor`) is plain data: name, port, which fields the connection window shows, OAuth addresses. The connection window is built from it, and a connection profile is nothing but a descriptor with some values replaced.
- The **session** is one logged-in connection. What it can do is in `session.features`: `list`, `stat` and `read` are always there; everything else, such as `move`, `acl` or `versioning`, is present only if the server supports it. Menus and the info window follow from this. There are no checks for particular protocols in the user interface.

Features that a protocol lacks are replaced where possible. Without a server-side copy, for example, the engine downloads and uploads again.

Sessions get their environment as a `SessionContext`: login and trust questions, options, proxy-aware connections, OAuth, log. HTTP protocols use `HttpClient`, which adds proxy, certificate checks, repetition and the transcript.

Only a `BackendError` leaves a session. Its code tells the caller what can be done: ask for the password again, repeat, or show the message.

## Transfers and vaults

The transfer queue (`src/core/transfer`) lists the folders, compares with the target, asks about existing files, and moves the data in parts where the protocol allows it. It keeps a journal, so that interrupted transfers go on where they stopped. File contents are streamed; the memory in use does not depend on the size of a file.

A Cryptomator vault (`src/core/cryptomator`) is a wrapper around a session. The rest of the application sees an ordinary session with clear names and contents.

## Adding a protocol

1. Create `src/protocols/<name>/descriptor.ts` with `descriptors`, and `index.ts` with `protocol`. The descriptor must not import the implementation, because all descriptors are loaded at the start.
2. Add an entry to `src/protocols/index.ts`.
3. Extend `BaseSession`, which handles login, repetition of the login and the end of the connection.
4. Write tests in `test/protocols/<name>`. Every protocol runs the common suite `conformance(...)` from `test/support`. Test against software that somebody else has written, if there is any: a server that you write yourself repeats your misunderstandings.
5. Describe the protocol in [protocols.md](protocols.md), in both languages, including how it was tested. If it logs in with OAuth, add it to [oauth.md](oauth.md). A test compares both pages with the descriptors.

## Security

- Passwords and tokens are kept in the credential store of the operating system, never in bookmarks, and are removed from logs and transcripts.
- Pages run in a sandbox and load nothing from the internet. The main process checks every value that it gets from a page.
- Bookmarks and connection profiles can come from strangers. They cannot set options that would run programs or send credentials to another server.
- UploadDuck contains no code, icons or client IDs of Cyberduck. Contributions have to respect this: use the public documentation, not the source code of Cyberduck.
