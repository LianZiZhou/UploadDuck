# 从源代码构建

[English](../building.md)

## 准备工作

- [Node.js](https://nodejs.org/) 24。脚本用到了旧版本没有的功能。
- 运行完整测试：[Python](https://www.python.org/) 3.12
- 在 Linux 上构建 rpm 包：`rpmbuild`（软件包 `rpm`）

不需要编译器。唯一的原生库 `@napi-rs/keyring` 是预先编译好的。

## 从源代码运行

```sh
npm ci
npm run dev
```

`npm run dev` 会带源映射构建全部内容并启动 Electron。请把 `UPLOADDUCK_HOME` 设为用于测试的文件夹，以免影响您自己的书签和设置。

| 命令 | |
| --- | --- |
| `npm run build` | 构建发布版本到 `dist/` |
| `npm start` | 启动最近一次构建的结果 |
| `npm run cli -- --help` | 运行最近一次构建的命令行客户端 |
| `npm run typecheck` | 检查类型 |
| `npm test` | 运行测试 |
| `npm run test:electron -- test/protocols/sftp` | 用 Electron 自带的 Node.js 运行测试 |
| `npm run test:e2e` | 用真实的应用程序运行完整场景，见[下文](#用真实的应用程序运行场景) |
| `npm run licenses` | 收集所有随附软件包的许可证，见[下文](#软件包的许可证) |
| `npm run pack` | 在 `release/` 中生成应用程序文件夹 |
| `npm run dist` | 在 `release/` 中生成当前系统的安装包 |

## 测试

许多测试会连接其他项目用 Python 编写的服务器。请先创建一次环境：

```sh
python -m venv .venv-test
.venv-test/bin/python -m pip install -r test/requirements.txt          # Linux、macOS
.venv-test\Scripts\python.exe -m pip install -r test\requirements.txt    # Windows
```

Azure 的测试使用 Microsoft 的模拟器：`npm install --prefix .tools/azurite azurite`。缺少服务器的测试会自动跳过并给出说明。在构建服务器上，这会被视为错误：`scripts/check-skipped.mjs` 列出了那里允许跳过的测试组及其原因。

有两组测试还需要其他内容，缺少时会跳过：

- **OpenStack Swift 和 Keystone：** 需要各自独立的环境 `.venv-swift` 和 `.venv-keystone`，因为它们的软件包与其他软件包不兼容。用 `python -m pip install --no-deps setuptools -r test/requirements-swift.txt` 安装，另一个环境使用 `test/requirements-keystone.txt`。
- **Kerberos：** 需要 Java，以及由 `node test/core/kerberos/kerby.ts` 下载的服务器。

添加选项时，请在 `src/shared/defaults.ts` 中声明，并在 `src/ui/windows/preferences/catalogue.ts` 中说明。`node scripts/check-options.mjs` 会找出未声明、没有说明或从未被读取的选项。

可以只运行一部分测试，例如 `npx vitest run test/protocols/ftp`。用户界面的测试会打开 Electron 窗口；在没有显示器的 Linux 上，请在命令前加上 `xvfb-run`。

Electron 使用 BoringSSL 而不是 OpenSSL，缺少一些算法。凡是涉及加密或 TLS 的测试，请再用 `npm run test:electron` 运行一次。

### 用真实的应用程序运行场景

`npm run test:e2e` 会构建并启动应用程序，然后像用户一样操作它：连接、传输、编辑、使用保险库、在传输过程中退出。服务器在您的电脑上运行，来自 `.venv-test`；没有它时会跳过这些场景。约 30 个场景大约需要七分钟。应用程序使用 `.tmp/e2e` 下的独立文件夹，失败场景的截图和日志也在那里。

如果要测试已经完成的构建而不是重新构建，请在环境变量 `UPLOADDUCK_E2E_APP` 中指定其文件夹，例如 `dist`。

## 安装包

`npm run dist` 生成当前系统的 x64 和 Arm64 安装包，设置在 `electron-builder.yml` 中。必须先安装另一种架构的库，例如在使用 x64 处理器的 Windows 上：

```sh
npm install --no-save --force @napi-rs/keyring-win32-arm64-msvc
```

缺少它时构建不会失败，但应用程序在该架构上无法使用系统的凭据存储。其他系统的名称见 `electron-builder.yml`。

**签名。** 没有证书时，安装包不会签名。electron-builder 从环境变量 `CSC_LINK` 和 `CSC_KEY_PASSWORD` 读取证书，从 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD` 和 `APPLE_TEAM_ID` 读取用于 Apple 公证的帐户，参见其[文档](https://www.electron.build/code-signing)。Apple 芯片的 Mac 只能启动已签名的程序，因此测试时请使用临时（ad-hoc）签名：

```sh
npm run dist -- -c.mac.identity=- -c.mac.hardenedRuntime=false
```

**更新。** 应用程序在 `electron-builder.yml` 的 `publish` 所指定的仓库中，从已发布的版本里查找新版本。如果您分发自己的分支版本，请在那里和 `src/shared/links.ts` 中填写您自己的仓库，否则您的用户会收到本项目的版本。

## 用 GitHub Actions 发布

| 工作流 | 触发方式 | |
| --- | --- | --- |
| `ci.yml` | 推送到 `main` 或 `master`、拉取请求 | 在 Windows、macOS 和 Linux 上检查类型和许可证，运行全部测试和场景，并生成未打包的应用程序 |
| `release.yml` | `v1.2.0` 这样的标签 | 同样的测试，然后生成安装包并附加到发布**草稿** |
| `interop.yml` | 手动，以及每周一次 | 与容器中的真实服务器进行测试 |

> **这些工作流都还没有运行过。** 它们已经用 GitHub 的模式定义和 actionlint 检查过，其中能在 Windows 上运行的命令也在本地运行过。第一次运行时可能需要修正，尤其是在 macOS 和 Linux 上。

发布步骤：

1. 在 `package.json` 中设置版本并提交。
2. 创建并推送标签：`git tag v1.2.0`、`git push origin v1.2.0`。标签与版本不一致时工作流会停止。
3. 检查发布草稿，测试安装包，然后发布。从这时起，已安装的应用会提示这个更新。请把 `latest*.yml` 和 `*.blockmap` 文件留在发布中，更新需要它们。

`1.2.0-beta.1` 这样的版本会成为预发布版本。

以下仓库机密（secret）都是可选的。凡是没有签名或公证的内容，日志中都会有警告。

| 机密 | |
| --- | --- |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` | 用于 Windows 的证书（base64 编码的 `.pfx` 文件）及其密码 |
| `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD` | 用于 macOS 的 *Developer ID Application* 证书及其密码 |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | 用于 Apple 公证的帐户 |

## 软件包的许可证

`npm run licenses` 会列出最终进入应用程序的所有软件包：esbuild 打包的、electron-builder 附带的，以及 Electron。它会写入 `THIRD-PARTY-NOTICES.txt` 和“关于”窗口的列表（`src/ui/windows/about/licenses.json`）。每次更改依赖之后请运行它，并提交这两个文件。如果某个许可证不在 `scripts/licenses.mjs` 的允许列表中，命令会失败；扩充列表之前，请先考虑该许可证是否可以接受。
