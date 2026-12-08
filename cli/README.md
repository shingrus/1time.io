# 1time CLI

`1time` is a command-line client for [1time.io](https://1time.io), an end-to-end encrypted one-time secret sharing service.

Use it to share passwords, API keys, tokens, private notes, and other sensitive text as self-destructing links from your terminal.
It can also share encrypted files with one-time download links.

Prefer the browser? The [1time Chrome extension](https://chromewebstore.google.com/detail/1time-%E2%80%94-one-time-secret-l/oclenaeccacnolionlpiefekmmbppgkb) turns any selected text into a one-time link from the right-click menu.

## Why Use 1time CLI

- End-to-end encrypted: the secret is encrypted locally before it is sent to the server.
- One-time links: once the recipient opens the link, the stored payload is deleted.
- Simple terminal workflow: pipe a secret in, get a secure link out.
- Good for developer secrets: API keys, access tokens, SSH snippets, passwords, and incident-response notes.

## Quick Start

Install from npm:

```bash
npm install -g @1time/cli
```

Create a one-time link from `stdin`:

```bash
printf 'my-api-key' | 1time send
```

Read a one-time link:

```bash
1time read 'https://1time.io/v/#...'
```

Create a one-time file link:

```bash
1time send-file ./backup-codes.txt
```

Download a one-time file:

```bash
1time read-file 'https://1time.io/f/#...'
```

## How It Works

1. You send a secret from your terminal.
2. The CLI encrypts it locally using the same protocol as the web app. Links are short: `/v/#` (or `/f/#` for files) plus 24 characters. A self-hosted server must be updated to accept them; the CLI does not fall back to old links, and still reads old 42-character links.
3. The backend stores only ciphertext plus a SHA-256 hash of the read token — never the token itself, so the stored record cannot read or destroy the secret.
4. The recipient opens the one-time link and decrypts the payload with the key material stored in the URL fragment.

The server does not receive the plaintext secret.

## Install

From npm:

```bash
npm install -g @1time/cli
```

From this repository:

```bash
cd cli
npm install -g .
```

Requires Node.js `20+`.

## Commands

### `1time send`

Create an encrypted one-time link.

Input precedence:

1. piped `stdin`
2. `1TIME_SECRET`
3. positional secret argument

Examples:

```bash
printf 'postgres://user:pass@host/db' | 1time send
```

```bash
1TIME_SECRET='sk_live_123' 1time send
```

```bash
1time send 'temporary-password-123'
```

Use a custom host:

```bash
printf 'hello' | 1time send --host 1time.io
printf 'hello' | 1time send --host https://1time.io
printf 'hello' | 1time send --host http://127.0.0.1:8080
```

Set a custom expiry:

```bash
printf 'hello' | 1time send --expires-in 23h
printf 'hello' | 1time send --expires-in 2d
printf 'hello' | 1time send --expires-in 2d23h
```

Allow more than one view before the link self-destructs:

```bash
printf 'hello' | 1time send --views 3
```

### `1time read <link>`

Fetch and decrypt a one-time link.

The secret goes to `stdout`. The number of views left on the link is reported on `stderr`, so piping stays clean.

Examples:

```bash
1time read 'https://1time.io/v/#...'
```

```bash
1time read --host http://127.0.0.1:8080 'http://127.0.0.1:8080/v/#...'
```

`read` also opens a private answer link from `1time request` (`https://1time.io/v/#r....`, `#r....` or `r....`). An answer can be read once.

### `1time request`

Ask someone else for a secret. You get a request link to send them; they type the secret into it, and only you can read it, once.

Without `--wait`, stdout has two lines: the request link, then your private answer link. Read the answer later with `1time read`:

```bash
1time request --note "Stripe test key" --expires-in 2d
1time read 'https://1time.io/v/#r....'
```

With `--wait`, the command stays open and prints only the answer on stdout, so it fits in a script. The request link goes to stderr:

```bash
KEY=$(1time request --wait --note "Stripe test key")
```

Exit codes: `0` answer printed, `1` the request expired or failed, `130` interrupted. On Ctrl-C the request is cancelled and its link stops working.

The wait checks every 30 seconds at first and less often later, and stops when the request expires.

### `1time send-file <path>`

Create an encrypted one-time file link.

Examples:

```bash
1time send-file ./secret.pdf
```

```bash
1TIME_PASSPHRASE='extra-passphrase' 1time send-file ./backup-codes.txt
```

```bash
1time send-file --host http://127.0.0.1:8080 --passphrase 'extra-passphrase' ./report.zip
```

```bash
1time send-file --expires-in 2d23h ./report.zip
```

```bash
1time send-file --views 3 ./report.zip
```

### `1time read-file <link>`

Fetch, decrypt, and save a one-time file link.

By default, the file is written to the current directory using the original filename. The number of downloads left on the link is reported on `stderr`.

Examples:

```bash
1time read-file 'https://1time.io/f/#...'
```

```bash
1TIME_PASSPHRASE='extra-passphrase' 1time read-file 'https://1time.io/f/#...'
```

```bash
1time read-file --out ./downloads/secret.pdf 'https://1time.io/f/#...'
```

## MCP server

`1time mcp` starts a Model Context Protocol server on stdio, so an AI assistant can send secrets, ask people for secrets and read one-time links. It has no dependencies and writes only protocol messages to stdout.

Tools:

- `send_secret`: create a one-time link for a secret.
- `request_secret`: create a request link and get a `request_id`.
- `collect_answer`: wait for the answer to a request and read it once.
- `read_secret`: read a one-time link or a private answer link from the server's host.

By default a received secret is saved to an owner-only local file, and only the file path is returned. The model does not see the secret. Use `--return-plaintext` to return the secret text to the model instead. Use `--out-dir <dir>` to choose the folder for the files; the default is a new folder in the system temp directory. Use `--host <host-or-origin>` to pick the host; the server reads links from that host only.

Open requests live in the server's memory. If the server restarts, their answers cannot be collected. The server asks about one request at most every 30 seconds. File permissions are not enforced on Windows.

```json
{
  "mcpServers": {
    "1time": {
      "command": "npx",
      "args": ["-y", "@1time/cli", "mcp"]
    }
  }
}
```

## Command Reference

- `--host <host-or-origin>`
- `--expires-in <duration>` for `send` and `send-file`; supports `h` and `d`, for example `23h`, `2d`, or `2d23h`; default is `1d`; maximum is `30d`
- `--note <text>` for `request`; a message for the person answering, at most 80 characters
- `--wait` for `request`; wait for the answer and print only it on `stdout`
- `--expires-in <duration>` for `request` uses the same format; default is `1d`; maximum is `7d`
- `--views <N>` for `send` and `send-file`; how many times the link can be opened (downloads for files) before it self-destructs; default is `1`; maximum is `10`
- `--passphrase <passphrase>` for `send-file` and `read-file`
- `--out <path>` for `read-file`
- `--return-plaintext` and `--out-dir <dir>` for `mcp`
- `-h`, `--help`

## Host Rules

- default host is `1time.io`
- bare hosts like `1time.io` are normalized to `https://1time.io`
- `https://...` is accepted
- `http://...` is rejected except for loopback hosts such as `127.0.0.1`

## Security Notes

- Prefer `stdin` for `send`.
- `1time send 'secret'` is supported for convenience, but it is insecure because command-line arguments can leak through shell history and process listings.
- `1time read <link>` also places the full secret link in command history and process listings. In this protocol, the URL fragment contains the decryption material.
- `send-file` and `read-file` support optional passphrases via `--passphrase` or `1TIME_PASSPHRASE`.
- Without `--wait`, the private answer link from `1time request` is the only way to read the answer. Keep it to yourself.
- With `--wait`, the keys exist only in the running process. If it is stopped, the answer cannot be read and the person must be asked again.
- `--expires-in` and `--views` are validated locally before the CLI sends the secret or file.

## Current Limitations

- `read` currently accepts the link as a command argument only

## Local Development

Run directly from the repository root:

```bash
node cli/index.mjs --help
printf 'hello' | node cli/index.mjs send
node cli/index.mjs read 'https://1time.io/v/#...'
```

Run tests:

```bash
cd cli
npm test
```

## Release

Publish from `cli/` so npm uses this README for the package page:

```bash
cd cli
npm login
npm pack --dry-run
npm publish --access public
```

The package syncs the shared protocol before `npm test`, `npm pack`, and `npm publish`, so the published CLI includes the current encryption logic.
