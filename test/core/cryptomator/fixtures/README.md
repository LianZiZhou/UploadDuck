# Sample vaults

Every `*.json.gz` file holds one vault: `files` maps the paths in the vault to their contents (Base64), `folders` lists its
folders and `nodes` the clear-text tree as the writing application saw it. The vaults are packed because their paths
exceed the limits of git and of some file systems on Windows.

## Vaults written by Cryptomator

Written on 2026-12-26 with cryptofs, the library behind the Cryptomator applications, used as a black box through its
public API (Java 21, jars from Maven Central with verified checksums). Passphrase: `correct horse battery staple`

| File | Written by | Vault format | Cipher combination | Shortening threshold |
| --- | --- | --- | --- | --- |
| `v6.json.gz` | cryptofs 1.8.9, cryptolib 1.2.1 | 6 | SIV_CTRMAC (the only one) | 129 (fixed) |
| `v7.json.gz` | cryptofs 1.9.15, cryptolib 1.4.1 | 7 | SIV_CTRMAC (the only one) | 220 (fixed) |
| `v8-ctrmac.json.gz` | cryptofs 2.9.0, cryptolib 2.2.1 | 8 | SIV_CTRMAC | 220 |
| `v8-gcm.json.gz` | cryptofs 2.9.0, cryptolib 2.2.1 | 8 | SIV_GCM | 220 |

All four have the same clear-text tree. `<long>` stands for `long-` followed by 18 times `0123456789`; `after` was created
as `before` and renamed, `overwritten.txt` was written twice, and byte `i` of the `.bin` files is `i mod 251`.

| Path | Content | SHA-256 |
| --- | --- | --- |
| `/32767.bin` | 32767 bytes | `12ac503ad686bf1dbc1c7b3e0d83c02a8eae02da9519d0ea51b6aa4198d08ddf` |
| `/32768.bin` | 32768 bytes | `09fed9cbfb98b6ab0f3e8ff63b7b1f9b0e07d58b225295c78fdc023cc4985a72` |
| `/32769.bin` | 32769 bytes | `346e2310c7233f7723048e8289ba7a299d635ded9723dfea5248773f5b7684b8` |
| `/70000.bin` | 70000 bytes | `9dc177c2fde29dea8e7c29f7ddf147b7c449c99d049c62f3aac0a5933ecf76a3` |
| `/after` | folder |  |
| `/after/kept.txt` | 19 bytes | `15e45be36139bc7c1aa58c374baa6143a2e15030a08aef0e99ca714291f9147c` |
| `/decomposed-ü.txt` | 19 bytes | `7626bfd1ad8587409eaed1ff2f4455683459f74ffcec2a45f0c2531273ceb3d1` |
| `/empty folder` | folder |  |
| `/empty.bin` | 0 bytes | `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855` |
| `/hello.txt` | 14 bytes | `8ef88dcca8f5c0c71308ca781f447cfa61c4a58add47cc949e58d4274dc94739` |
| `/link-to-file` | link to `hello.txt` |  |
| `/link-to-folder` | link to `nested/deeper` |  |
| `/<long>-dir` | folder |  |
| `/<long>-dir/inside.txt` | 25 bytes | `3f7a42c384595dc32bd8c102456ce0e2c5258829af2fc30b908b7957bbc030a9` |
| `/<long>-link` | link to `hello.txt` |  |
| `/<long>.txt` | 26 bytes | `084fc5f94f57e0f9e8aecf006056b93e17bc5947980a96f98318b88e50fb2932` |
| `/nested` | folder |  |
| `/nested/deeper` | folder |  |
| `/nested/deeper/deepest` | folder |  |
| `/nested/deeper/deepest/file.txt` | 17 bytes | `b31dab2f393b2842f0dfcdf1c2beb3e489c66cc8c4d2ef6907b6379a885d5496` |
| `/overwritten.txt` | 6 bytes | `16367aacb67a4a017c8da8ab95682ccb390863780f7114dda0a0e0c55644c7c4` |
| `/Ünïcödé 中文 🦆.txt` | 11 bytes | `88191bfd1b21c856bb813d16fd07b9565d7625e928f433b64c999b31328ed9ac` |

## Random sessions

`random.test.ts` checks random operations against a model. On 2026-12-26 longer sessions of the same kind were run with
cryptofs 1.9.15 (format 7) and 2.9.0 (format 8, both cipher combinations) as the peer: at least 220 operations by us, whose
result cryptofs had to list and read, then as many by cryptofs, whose result we had to read. For the Unified Vault Format,
cryptolib 3.0.0-beta1 has read what we had written. The sessions included uploads cut at arbitrary bytes and continued,
uploads in parts, failing requests, two clients at once, and changed, cut and exchanged files. They need Java and jars that
are not part of the repository.

Known limits that no client can overcome: in every format, the Unified Vault Format included, nobody notices when the server
puts back an older complete version of a file or exchanges two whole files, because contents are bound neither to a name nor
to a time. In formats 7 and 8, missing chunks at the end of a file are only noticed when the cut is not at the border of a
chunk; the Unified Vault Format notices every cut.

cryptofs 1.9.15 itself does not find links and folders again after it has renamed them from one shortened name to another,
since it keeps the old full name. We report such entries as unreadable.

## Unified Vault Format

`uvf-cryptolib.json.gz` was written on 2026-12-26 with the public API of cryptolib 3.0.0-beta1 (Java 21, Maven Central, verified
checksums), a pre-release of the library behind Cryptomator. Passphrase: `correct horse` (Argon2id). It has a shortening
threshold of 220 and two seeds, of which the second one was added before `/after rotation` was created.

`uvf.json.gz` and `uvf-vectors.json` are the official test vectors of specification version 1, commit of 2026-12-09, from
<https://github.com/encryption-alliance/unified-vault-format/tree/main/test-vectors>. Passphrase: `password`

> MIT License, Copyright (c) 2024 Encryption Alliance
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
> documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
> rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
> persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
> Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
> WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
> COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
> OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
