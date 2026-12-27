# Building from source

[简体中文](zh-CN/building.md)

## Requirements

- [Node.js](https://nodejs.org/) 24. The scripts need features that older versions lack.
- For the complete tests: [Python](https://www.python.org/) 3.12
- For rpm packages on Linux: `rpmbuild` (package `rpm`)

No compiler is necessary. The only native library, `@napi-rs/keyring`, comes ready-made.

## Running from source

```sh
npm ci
npm run dev
```

`npm run dev` builds everything with source maps and starts Electron. Set `UPLOADDUCK_HOME` to a folder for tests, so that your own bookmarks and settings stay untouched.

| Command | |
| --- | --- |
| `npm run build` | Builds everything for release into `dist/` |
| `npm start` | Starts the last build |
| `npm run cli -- --help` | Runs the command line client of the last build |
| `npm run typecheck` | Checks the types |
| `npm test` | Runs the tests |
| `npm run test:electron -- test/protocols/sftp` | Runs tests with Electron's Node.js |
| `npm run test:e2e` | Runs whole scenarios with the real application, see [below](#scenarios-with-the-real-application) |
| `npm run licenses` | Collects the licences of all shipped packages, see [below](#licences-of-packages) |
| `npm run pack` | Builds the application as a folder in `release/` |
| `npm run dist` | Builds the installers for this system in `release/` |

## Tests

Many tests talk to servers of other projects, written in Python. Create an environment for them once:

```sh
python -m venv .venv-test
.venv-test/bin/python -m pip install -r test/requirements.txt          # Linux, macOS
.venv-test\Scripts\python.exe -m pip install -r test\requirements.txt    # Windows
```

The tests for Azure use Microsoft's emulator: `npm install --prefix .tools/azurite azurite`. Tests whose server is missing skip themselves and say so. On the build machines this is an error: `scripts/check-skipped.mjs` lists the groups that may be skipped there, with the reason.

Two groups of tests need more, and are skipped without it:

- **OpenStack Swift and Keystone:** environments of their own, `.venv-swift` and `.venv-keystone`, because their packages do not go together with the others. Install them with `python -m pip install --no-deps setuptools -r test/requirements-swift.txt`, and `test/requirements-keystone.txt` for the other one.
- **Kerberos:** Java, and the servers that `node test/core/kerberos/kerby.ts` downloads.

If you add an option, declare it in `src/shared/defaults.ts` and describe it in `src/ui/windows/preferences/catalogue.ts`. `node scripts/check-options.mjs` finds options that are not declared, not described or read nowhere.

Run a part with `npx vitest run test/protocols/ftp`. The tests of the user interface open Electron windows; on Linux without a display put `xvfb-run` in front.

Electron contains BoringSSL instead of OpenSSL, which lacks some algorithms. Run everything that has to do with cryptography or TLS a second time with `npm run test:electron`.

### Scenarios with the real application

`npm run test:e2e` builds the application, starts it, and operates it like a user: connecting, transferring, editing, vaults, quitting in the middle of a transfer. The servers run on your computer and come from `.venv-test`; without it the scenarios are skipped. The about 30 scenarios take about seven minutes. The application gets folders of its own below `.tmp/e2e`, where you also find pictures and logs of failed scenarios.

To test a finished build instead of a new one, name its folder in the environment variable `UPLOADDUCK_E2E_APP`, for example `dist`.

## Packages

`npm run dist` builds the packages of the system it runs on, for x64 and Arm64. The settings are in `electron-builder.yml`. The library for the other architecture has to be installed first, for example on Windows with an x64 processor:

```sh
npm install --no-save --force @napi-rs/keyring-win32-arm64-msvc
```

If it is missing, the build does not fail, but the application cannot use the credential store of the system there. The names for other systems are in `electron-builder.yml`.

**Signing.** Without a certificate the packages are not signed. electron-builder reads certificates from the environment variables `CSC_LINK` and `CSC_KEY_PASSWORD`, and the account for the notarisation by Apple from `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`; see its [documentation](https://www.electron.build/code-signing). Macs with Apple silicon only start signed programs, so use an ad-hoc signature for tests:

```sh
npm run dist -- -c.mac.identity=- -c.mac.hardenedRuntime=false
```

**Updates.** The application looks for new versions among the published releases of the repository that `publish` in `electron-builder.yml` names. If you distribute a fork, enter your own repository there and in `src/shared/links.ts`; otherwise your users are offered the versions of this project.

## Releases with GitHub Actions

| Workflow | Started by | |
| --- | --- | --- |
| `ci.yml` | every push to `main` or `master`, pull requests | Types, licences, all tests, the scenarios and an unpacked application on Windows, macOS and Linux |
| `release.yml` | a tag such as `v1.2.0` | The same tests, then the installers, attached to a **draft** release |
| `interop.yml` | by hand, every week | Tests against real servers in containers |

> **None of these workflows has run yet.** They were checked against GitHub's schema and with actionlint, and the commands that work on Windows were run there. Expect to have to correct something at the first run, above all on macOS and Linux.

To make a release:

1. Set the version in `package.json` and commit.
2. Create and push the tag: `git tag v1.2.0`, `git push origin v1.2.0`. The workflow stops if the tag and the version differ.
3. Check the draft release, test the packages, and publish it. From then on, installed copies offer it as an update. Leave the files `latest*.yml` and `*.blockmap` in the release, because the updates need them.

Versions such as `1.2.0-beta.1` become pre-releases.

These secrets of the repository are optional. The log contains a warning for everything that is not signed or notarised.

| Secret | |
| --- | --- |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` | Certificate for Windows as `.pfx` file in base64, and its password |
| `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD` | *Developer ID Application* certificate for macOS, and its password |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Account for the notarisation by Apple |

## Licences of packages

`npm run licenses` lists every package that ends up in the application: what esbuild has bundled, what electron-builder packs, and Electron. It writes `THIRD-PARTY-NOTICES.txt` and the list of the *About* window (`src/ui/windows/about/licenses.json`). Run it after every change of the dependencies and commit both files. It fails when a licence is not on the allow list in `scripts/licenses.mjs`; think about whether the licence is acceptable before you extend the list.
