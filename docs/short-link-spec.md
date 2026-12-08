# Short link format (spec)

Status: steps 1 (read everywhere), 2 (the website creates new links) and the first part of step 3 (the CLI, with the MCP server, and the Chrome extension create new links) are implemented, and `agent-spec.md`, `/developers` and `llms.txt` describe creating short links (the snippets on `/developers` follow in a separate change); the Zapier app and the blog posts' remaining copy are not updated.

## Goal

- Shorten the secret link fragment from 42 to 24 characters.
- Raise the key from 120 to 132 random bits, which meets the NIST 128-bit floor
  and post-quantum security Category 1 (the AES-128 class).
- Keep the one-time promise: a link that was read, burned or expired can never
  be made to work again by someone who holds it.
- Text and files move together. Old 42-character links keep working forever.

## Link

```
https://1time.io/v/#<key 22><marker 2>     text
https://1time.io/f/#<key 22><marker 2>     file
```

- `key`: 22 random base64url characters from `getRandomString` (132 bits).
- `marker`: the expiry day in 2 characters, the same code request links use:
  `ceil((now + duration) / 1 day) mod 3968`, first character any base64url
  character, second only `A-Za-z0-9`. A link therefore never ends in `-` or `_`.
- `token` = `key + marker`, 24 characters. It is the only thing in the link.

An old 42-character link cut to exactly 24 characters can be read as a short link
and shown as "read or expired" instead of "broken"; accepted.

Formats are told apart by length: 42 is the old format, 24 the new one, `r.` plus
65 is a request answer. A cut new link is shorter than 24 and is reported as
broken, never as "already read".

## Derivation

HKDF-SHA256, salt `onetimelink:v4`. Input text is UTF-8 encoded, as today.

| Value | Input | Info | Output |
|---|---|---|---|
| id tail | `token` | `id` | 16 bytes, base64url (22 characters) |
| AES-256-GCM key | `token + passphrase` | `encrypt` | 256 bits |
| read token | `token + passphrase` | `auth` | 32 bytes, hex |

- `id` = `marker + id tail`, 24 characters. The marker is in clear at the front
  so the server can check it. The length differs from old secret ids (22) and
  request ids (23), so the three id spaces never overlap.
- The id depends on the link only, never on the passphrase. A wrong or missing
  passphrase still finds the secret and gets `wrong key`, which is what makes the
  page ask for the passphrase.
- The token comes first in `token + passphrase` and has a fixed length, so the
  boundary is unambiguous.
- `readTokenHash` = SHA-256 of the read token's hex string, as in save scheme v3.
- Encryption, IV, payload layout and the burn token are unchanged.

## Save

`POST /api/saveSecret` gains two fields: `id` and `v: 4`. `POST /api/saveFile`
needs `id` and `v=4` (multipart and chunked). `id` without `v: 4` answers `error`.
No new endpoint, so the Cloudflare `/api/*` allowlist is unchanged.

For a save that carries `id`, the server:

1. Checks the shape: 24 base64url characters with a valid marker.
2. Clamps `duration`, then checks that the marker agrees with
   `ceil((now + duration) / 1 day)` to within one day. Otherwise it answers
   `clock` and stores nothing.
3. In one `WATCH`/`MULTI`, refuses with `exists` when any of `messageKey<id>`,
   `fileKey<id>` or `secretSeen:<id>` exists. Otherwise it writes the record and
   `secretSeen:<id>` together.
4. Answers `ok` with `newId` equal to the id.

When another request holds the claim at the same moment, the server answers
`503 {"status":"retry"}`. Clients do not repeat a text save on it: they fail and the user tries again (the website's and the CLI's chunk uploads retry 5xx as before).

Chunked uploads: `exists` and `clock` are HTTP 200 without `newId`. The clock is
checked when the upload starts and again at completion, because the record's
lifetime starts there. The id is claimed at completion. A lost claim or a failed
clock check removes the blob and the upload record, so a resend of any slice
answers `exists` or `clock`. A request already in flight during the
removal can still get one `500`.

`secretSeen:<id>` lives for `duration + 3 days`. It is never deleted on read,
burn or expiry of the secret.

On `exists` the website, the CLI and the extension do not retry on their own: they
show "Try again", and the next attempt makes a fresh token. A sender whose first
response was lost gets `exists` for its own save. On `clock` it tells the
user to check the device clock, as the request page does.

A save without `id` takes the old path with a server-generated 22-character id.
That path stays for old CLIs and extensions, the Zapier app and clients built
from the public spec.

`/api/get`, `/api/getFile`, `/api/secretStatus` and `/api/burn` accept 24-character
ids next to the existing lengths. Their request and response shapes do not change.

## Why a known link cannot be revived

Someone who holds the link knows the key, so they can compute the id and ask the
server to store new content under it. Two server-side rules stop this:

| When they try | What stops it |
|---|---|
| From creation until three days after the creation time plus duration | `secretSeen:<id>` exists, so the save answers `exists`, whether the original was read, burned, expired or is still waiting |
| Later | The marker inside the id is in the past, and no positive duration can make it match the server clock, so the save answers `clock` |

The server accepts a marker one day ahead of its own day, so a sender's marker can be a day later than the real end. Three days (not two) keep `secretSeen` alive until even that marker is two days in the past, where the clock check refuses every duration. The two windows overlap, so there is no gap. The marker cannot be moved
forward: it is an input to the id derivation, so another marker gives another id,
which is another link.

This is stricter than request links, where the server cannot see the marker
inside the id and the client's date check is the only guard after the "seen"
record is gone. Here a client that skips the date check gains nothing.

Limits:

- The marker wraps after 3968 days (about 11 years). An old link can then be
  registered again for about a month.
- Whoever takes the link before the recipient can still read the secret. The
  recipient then sees "already read". Nothing in a link-only design prevents it.

## Read

1. Fragment length 24: new format. Length 42: old format, unchanged.
2. The page checks the marker first. If today is more than 33 days before the
   marker day or more than one day after it, it shows the existing
   "read or expired" screen and sends nothing.
3. It derives the id and continues as today: `/api/get {id, hashedKey}`, then the
   passphrase prompt on `wrong key`.

My Secrets stores and polls ids as today; only their length differs.

## Strength

| Attacker | Old link | New link |
|---|---|---|
| Holds the ciphertext and guesses offline (includes the quantum case) | 120 bits | 132 bits |
| Holds nothing and guesses against the live server | 248 bits | 132 bits |

- The second row is lower on paper only: 2^132 requests is impossible, and
  Grover's algorithm cannot be run against a server.
- Neither format has a per-secret salt, so an attacker with the whole database
  tests each guess against every stored secret at once. With a million live
  secrets, "break any one" costs about 20 bits less in both formats.
- The derived id gives the server an offline test for a guessed key. The stored
  read-token hash already does that today.

Allowed claim: "132-bit key, meets NIST post-quantum security Category 1". Not
allowed: "256-bit security" or "128-bit after Grover". The cipher is still
AES-256-GCM, but the strength is that of the key in the link.

## Rollout

1. **Read everywhere.** Server accepts `id` saves. Web pages and CLI read both
   formats. The extension and Zapier app only create links and have no read path,
   so nothing changes there until step 3. Every sender still creates old links.
2. **Two weeks later:** the website creates new links (text and files; the id is
   derived from the token, so `show-link-ready.ts` derives it for short links). The log analysis and the Sheets export must
   learn the new answer sizes (31-byte `exists`, 50-byte `ok` with a 24-character
   id).
3. **After that:** CLI (with the MCP server) and the Chrome extension create new links, with no fallback to old links: a server that refuses `id` with `v: 4` (an old self-hosted one answers `{"status":"error","newId":"0"}`) makes them fail with "The server refused the save. It may be too large, or the server, if self-hosted, does not support short links yet." (a current server gives the same `error` answer for oversized input). Then the Zapier app does. Request links stay at 120 bits. `agent-spec.md`,
   `llms.txt`, `/developers`, AGENTS.md and the HKDF and quantum blog posts
   describe the new format and carry the corrected strength claims (done).

`protocol.mjs` stays the single source and is re-synced into `cli/`, `zap/` and
`extension/`. A shared test vector for the id, marker and read token is pinned in
both the Go and the Node tests, next to `TestInteropVectorFromProtocolMjs`.

## Not in this change

- Request links keep their 20-character random part (120 bits).
- No new file encryption format.
- The copy fixes for today's "128-bit after Grover" claims can ship earlier, on
  their own.

## Open points

- How to measure adoption of the new format: a Redis counter per save scheme, or
  nothing.
