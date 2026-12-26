# 架构

[English](../architecture.md)

UploadDuck 是用 TypeScript 编写的 Electron 应用。本页为贡献者提供概览。代码和测试的规则见 [AGENTS.md](../../AGENTS.md)。

## 进程

```text
 窗口（沙盒中的页面）                  src/ui
     │  │
     │  └── shell：菜单、对话框、剪贴板 ── 主进程     src/main, src/preload
     │                                      │ 启动
     └───── engine：会话、文件、传输 ───── 引擎进程   src/engine, src/core, src/protocols

 uduck 命令行客户端 ── src/cli ── 直接使用 src/core 和 src/protocols
```

- **主进程**（`src/main`）：窗口、菜单、系统对话框、通知、更新，以及操作系统要求打开的一切：文件、地址、OAuth 重定向。
- **引擎**（`src/engine`）：Electron 的实用进程（utility process）。它持有所有连接，因此缓慢的服务器或很大的文件夹不会使窗口停滞。它没有用户界面；“是否接受这个主机密钥？”之类的问题会发送给窗口，然后等待回答。
- **窗口**（`src/ui`）：沙盒中的 React 页面，不能访问 Node.js。预加载脚本为它们提供两个带类型的接口：`window.duck.shell` 用于主进程，`window.duck.engine` 用于引擎。方法和事件在 `src/shared/api.ts` 中声明，跨越边界的只有普通数据。

## 文件夹

| 文件夹 | 内容 |
| --- | --- |
| `src/core/contracts` | 所有接口。请从这里读起：`item.ts`、`host.ts`、`session.ts`、`context.ts`、`services.ts` |
| `src/core` | 每项服务一个文件夹：凭据、首选项、书签、连接配置文件、传输、保险库、编辑器、代理等；基础部分在 `net`、`session` 和 `util` 中 |
| `src/protocols/<name>` | 每个协议一个文件夹 |
| `src/engine`, `src/main`, `src/preload` | 上述各个进程 |
| `src/ui/kit` | 具有 20 世纪 90 年代 Windows 外观的控件 |
| `src/ui/windows/<name>` | 每个窗口一个文件夹 |
| `src/shared` | 进程之间的接口、命令和菜单、默认首选项、翻译 |
| `src/locales` | 用户界面的译文 |
| `src/cli` | `uduck` |
| `resources/profiles` | 附带的连接配置文件 |
| `test` | 测试，结构与 `src` 相同 |

## 会话与功能

协议是一个 `ProtocolModule`：包含描述符和一个创建 `Session` 的函数。

- **描述符**（`ProtocolDescriptor`）是普通数据：名称、端口、连接窗口显示哪些输入栏、OAuth 地址。连接窗口就是根据它生成的，而连接配置文件只不过是替换了部分值的描述符。
- **会话**是一个已登录的连接。它的能力由 `session.features` 说明：`list`、`stat` 和 `read` 始终存在；`move`、`acl`、`versioning` 等其他功能只有在服务器支持时才存在。菜单和信息窗口据此决定显示什么，用户界面不会针对某个协议做判断。

协议缺少的功能会尽可能用其他方式代替。例如服务器不能复制文件时，引擎会先下载再上传。

会话通过 `SessionContext` 得到运行环境：登录和信任方面的询问、选项、支持代理的连接、OAuth、日志。HTTP 协议使用 `HttpClient`，它负责代理、证书检查、重试和通信记录。

离开会话的错误只有 `BackendError`。它的代码告诉调用方可以怎么做：重新询问密码、重试，或者显示消息。

## 传输与保险库

传输队列（`src/core/transfer`）列出文件夹，与目标比较，询问如何处理已有文件，并在协议允许时分段传输数据。它会写日志，使中断的传输可以从停止的地方继续。文件内容以流的方式处理，内存占用与文件大小无关。

Cryptomator 保险库（`src/core/cryptomator`）是套在会话外面的一层。对应用程序的其余部分来说，它就是一个名称和内容都是明文的普通会话。

## 添加协议

1. 创建 `src/protocols/<name>/descriptor.ts`（导出 `descriptors`）和 `index.ts`（导出 `protocol`）。描述符不得导入实现部分，因为启动时会加载所有描述符。
2. 在 `src/protocols/index.ts` 中添加条目。
3. 继承 `BaseSession`，它负责登录、重新登录和连接的结束。
4. 在 `test/protocols/<name>` 中编写测试。每个协议都要运行 `test/support` 中的公共测试 `conformance(...)`。如果有别人编写的软件，请用它来测试：自己编写的服务器会重复自己的误解。
5. 在 [protocols.md](protocols.md) 中用两种语言说明该协议，包括它是如何测试的。如果它使用 OAuth 登录，还要写入 [oauth.md](oauth.md)。有一项测试会把这两个页面与描述符进行比较。

## 安全

- 密码和令牌保存在操作系统的凭据存储中，绝不写入书签，并会从日志和通信记录中去除。
- 页面在沙盒中运行，不从互联网加载任何内容。主进程会检查来自页面的每个值。
- 书签和连接配置文件可能来自陌生人。它们不能设置会运行程序或把凭据发送到其他服务器的选项。
- UploadDuck 不包含 Cyberduck 的代码、图标或客户端 ID。贡献者必须遵守这一点：请使用公开文档，不要使用 Cyberduck 的源代码。
