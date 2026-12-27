# UploadDuck: rules for everyone working on this repository

UploadDuck is a cross-platform (Windows, macOS, Linux) Electron file transfer client that aims at the feature set of Cyberduck 9, with the look of a 1990s Win32 application. Licence: AGPL-3.0-only.

## Layout and ownership

| Path | Content |
| --- | --- |
| `src/core/contracts` | Interfaces of everything. Read `item.ts`, `host.ts`, `session.ts`, `context.ts`, `services.ts` first. |
| `src/core/{errors.ts,util,net,session/base.ts,session/descriptor.ts}` | Foundation: errors, paths, streams, connector, `HttpClient`, XML, `BaseSession`. |
| `src/core/<service>` | One folder per service in `services.ts`. |
| `src/protocols/<name>` | `descriptor.ts` exports `descriptors` (no imports of the implementation); `index.ts` exports `protocol: ProtocolModule`. |
| `src/engine` | Utility process: sessions, browser operations, RPC server. |
| `src/main`, `src/preload` | Electron main process and bridge. |
| `src/ui/kit` | Win32 controls. `src/ui/windows/<kind>`: one folder per window. `src/ui/dev/mock.ts`: mock bridge. |
| `src/shared` | RPC API, commands, preference defaults, i18n. |
| `src/cli` | `uduck` command line client. |
| `test/support` | `createTestContext`, `testHost`, `MemoryServer`, `conformance`. |

You own only the paths named in your task (plus the matching `test/` folder). Many agents work in this tree at the same time:

- Never edit files you do not own, not even formatting. Shared files (`src/core/contracts`, `src/shared`, foundation, `test/support`, `package.json`, configs) belong to `lead`. If you need a change there, send `lead` one message with the exact, minimal edit and keep working around it; most requests are applied quickly.
- Errors in files of others are expected while they work. Check only your own paths: `npx tsc --noEmit -p tsconfig.json | Select-String 'src/protocols/ftp|test/protocols/ftp'`.
- Do not run `npm install`, `git` commands that change anything, or whole-tree formatters. Need a package? Ask `lead`; prefer the platform and the existing dependencies.
- Do not install software or change system configuration (services, shares, registry, firewall, certificates, credential store entries of others).
- Tests and scripts never touch the user's clipboard, home folder, Downloads, `%APPDATA%`, `~/.ssh`, `~/.aws` or credential store: give every program its own folders below `.tmp`, set a start path for the `file` protocol, and check it before you write.
- Temporary files go to `.tmp/<your-name>/`. Test servers bind to `127.0.0.1` on a free port and are stopped afterwards. Never contact real accounts or send credentials anywhere.

## Clean-room rule

Cyberduck is GPL software. Work from public documentation (`.ref/docs` has the Cyberduck help texts), RFCs, vendor API documentation and your own knowledge of protocols. Do not copy or translate Cyberduck source code, icons, OAuth client ids or connection profile files. Implementing the same behaviour, preference names, `.duck` and `.cyberduckprofile` file formats is fine.

## Code

- TypeScript, strict, ESM, `.ts`/`.tsx` extensions in imports, `import type` for types, erasable syntax only (no enums, namespaces or parameter properties). 2 spaces, single quotes, no semicolons.
- Small modules and plain functions; no speculative abstraction, no dead code, no TODOs, no stubs left behind. Comments explain why, briefly.
- Only `BackendError` leaves a session or service. Choose the code by what the user can do about it.
- Stream file contents; memory use must not depend on file size. Every operation honours `AbortSignal`. No leaked sockets, timers or listeners.
- HTTP protocols use `HttpClient` (proxy, trust prompts, transcript, retries come for free). TCP protocols use `context.connector`.
- Never write passwords, tokens or signatures to logs, transcripts or error messages.
- Code runs in Node 24 and in Electron, whose crypto is BoringSSL: no MD4, RC4, legacy DES, AES-CCM or OpenSSL-only curves/ciphers there. Use `@noble/ciphers`, `@noble/hashes` or own code, and verify with `node scripts/test-electron.mjs test/<your folder>`.
- User-visible text goes through `t('English source text', args)` in the UI. Engine code produces English messages; the UI translates known ones.

## Tests

- vitest: `npx vitest run test/protocols/ftp`. Every protocol runs the shared `conformance(...)` suite plus tests of its own specifics.
- Prefer independent implementations as test peers over mocks written by yourself, since a mock repeats your misunderstandings. Available: Python in `.venv-test/Scripts/python.exe` with pyftpdlib + pyOpenSSL, asyncssh, wsgidav + cheroot, moto (S3, STS, CloudFront, ...). Where nothing is available, write a strict mock from the vendor's documentation (validate method, path, headers, body, signature) and use published test vectors.
- Many agents test at the same time, and this machine runs out of ephemeral TCP ports now and then. `connect EADDRINUSE`, `socket hang up` or timeouts all over the place are a sign of that, not of a defect: run only your own folder, one run at a time, wait two minutes (sockets in TIME_WAIT) and repeat before you change code. Let tests reuse connections and servers, and never change system settings.
- Test fixtures that need Python skip themselves with a clear message when `.venv-test` is missing.

## Finishing

Your final message goes to `lead`. Keep it under 300 words: what works, how each part was verified (real server, mock, test vector, or not verified), known gaps, and requests. Report failures and unverified parts plainly; an honest gap is useful, a hidden one is not.
