# Servers for the interoperability tests

Every script starts one kind of server on the runner and describes it for `test/interop/external.test.ts` in environment variables, which are documented at the top of that file. `interop.yml` runs them:

```sh
bash .github/interop/start.sh openssh
npx vitest run test/interop/external.test.ts
```

The scripts are meant for a throw-away machine with Ubuntu 24.04: they install packages, create the user `duck` and change files below `/etc`. **Do not run them on your own computer.** The password is public; all servers listen on the loopback interface only, except iRODS, which needs a real address.

`target NAME KEY=VALUE...` in `common.sh` writes `INTEROP_TARGETS` and `INTEROP_<NAME>_<KEY>`:

| Key | Meaning |
| --- | --- |
| `PROTOCOL`, `VENDOR` | Identifier of the protocol and of its variant |
| `HOST`, `PORT`, `USER`, `PASSWORD` | Login |
| `KEY` | File with the private key. An OpenSSH certificate lies next to it as `<file>-cert.pub` |
| `PATH` | Existing, writable and empty folder. A bucket is created when it is missing |
| `REGION`, `CONTEXT`, `SECURE` | Region, path prefix, `false` for HTTP without TLS |
| `OPTIONS` | Hidden options as JSON |
| `EXPECT` | What the session has to report, as JSON |
| `SMB_DFS_LINK`, `SMB_SNAPSHOTS` | SMB only: DFS link that leads to `PATH`, and folder with two snapshots, see `test/protocols/smb/interop.ts` |
| `RESTART` | Command that restarts the server |
| `SKIP` | Titles of tests that the server cannot pass, as JSON, with a reason in the script |

None of this has run yet; see [Building](../../docs/building.md).
