# Build a 1time.io client

> Paste this whole document into your coding agent. It is the complete spec for creating and reading 1time.io one-time links from any language.
> Canonical implementation: https://github.com/shingrus/1time/blob/master/frontend/src/lib/protocol.mjs

Save scheme v3 · API version 1

## What you are building

1time.io is zero-knowledge. All encryption happens in your client. The server stores ciphertext and a hash; it never receives the plaintext, the decryption key, the passphrase, or anything that can read the secret. The key travels only in the link's URL fragment (`#…`), which is never sent to a server.

Implement:

1. `createTextLink(text, {expiresInSeconds, views, passphrase?, host?}) → link`
2. `readTextLink(link, {passphrase?}) → {text, viewsLeft, expiresIn}`
3. `createFileLink(bytes, {name, type, expiresInSeconds, views, passphrase?, host?}) → link`
4. `readFileLink(link, {passphrase?}) → {name, type, size, bytes, viewsLeft}`
5. `checkStatus(host, ids) → {id: exists}` (optional)
6. `checkCompatibility(host) → bool` (recommended)
7. Requesting a secret from someone else (optional, section 9)

## Hard rules

- Save with `v: 3` and `readTokenHash`. Never send `hashedKey` on a save. That is the deprecated v2 scheme: it uploads a value that can read and destroy the secret.
- Generate `randomKey` with a cryptographically secure RNG.
- Never send `randomKey`, the passphrase, or a full link to any server, log, analytics or crash report. The key belongs only in the URL fragment, never in a path or query string.
- `/api/get` and `/api/getFile` are destructive: every successful call uses up a view. Retry only when the response is HTTP `503` and the JSON body is `{"status":"retry"}`. Never retry on a timeout, a network error, or any other status: the view may already be gone.
- HTTPS only. Plain `http://` is acceptable only for loopback hosts (`127.0.0.1`, `localhost`, `::1`).
- Identify your client (see section 6).

## 1. Keys

Alphabet (64 characters):

    ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_

1. `randomKey`: 20 characters. For each secure random byte, take `alphabet[byte % 64]` (unbiased, because 256 is a multiple of 64).
2. `fullSecretKey = passphrase + randomKey`: plain string concatenation, passphrase first; use `""` when there is no passphrase.
3. HKDF-SHA256 (RFC 5869, extract-then-expand) with `ikm = UTF-8(fullSecretKey)`, `salt = UTF-8("onetimelink:v2")`, output length 32 bytes:
   - `info = "encrypt"` gives the AES-256-GCM key
   - `info = "auth"` gives 32 bytes; lowercase hex of them is `readToken` (64 characters)
4. `readTokenHash = lowercase_hex(SHA-256(UTF-8(readToken)))`

The most common porting bug: `readTokenHash` hashes the 64-character hex string, not the 32 raw bytes it encodes. Get this wrong and every link you create answers `wrong key`.

The salt says `v2` even under save scheme v3. That is correct; do not change it.

Library pointers: Go `crypto/hkdf` (1.24+), Python `cryptography.hazmat.primitives.kdf.hkdf.HKDF`, Swift CryptoKit `HKDF<SHA256>`, Kotlin/Java BouncyCastle `HKDFBytesGenerator`, Node and browsers WebCrypto `HKDF`.

## 2. Encryption

AES-256-GCM, a fresh random 12-byte IV per payload, 128-bit tag appended to the ciphertext, no associated data.

Text. Plaintext is `UTF-8(text)`. The wire value is a string:

    base64url(iv) + "." + base64url(ciphertext || tag)

base64url uses `-` and `_`, without `=` padding. To decrypt, split on `.`.

Files. Plaintext is a packed blob:

    uint32_be(len(meta)) || meta || fileBytes

where `meta` is UTF-8 JSON such as `{"name":"report.pdf","type":"application/pdf","size":1234}` (`size` is the length of `fileBytes`; use `application/octet-stream` when the type is unknown).
The wire value is raw bytes: `iv || ciphertext || tag`, with no base64 and no dot. To decrypt, the first 12 bytes are the IV.

## 3. Links

- Text: `https://{host}/v/#{randomKey}{id}`
- File: `https://{host}/f/#{randomKey}{id}`

- `id` is returned by the server: 22 base64url characters.
- A 42-character fragment is the format described above: the first 20 are `randomKey`, the last 22 are `id`.
- A 24-character fragment is a short link `token`: 22 random alphabet characters followed by a 2-character expiry marker (the same encoding as the request expiry code in section 9). The marker decodes to `day = 62 * index(marker[0]) + index(marker[1])`, with indexes in the alphabet; the second index must be below 62, or the link is broken. Read it like this:
  1. HKDF-SHA256 with `salt = UTF-8("onetimelink:v4")`, output length 32 bytes unless noted.
  2. `id = marker + base64url(HKDF(ikm = UTF-8(token), info = "id", 16 bytes))`: 24 characters, the marker being the token's last 2 characters. The passphrase is not part of the id.
  3. With `ikm = UTF-8(token + passphrase)`, `info = "encrypt"` gives the AES key and `info = "auth"` gives the `readToken` (lowercase hex). Call `/api/get` or `/api/getFile` as usual with this `id` and `readToken`; the request and response are unchanged.
  4. Before calling the API, check the marker: with `day` as above, `today = floor(nowMs / 86400000)` and `distance = (day − today) mod 3968` (non-negative), the link is valid when `distance` is `0` to `33`, or `3967`. Otherwise show it as expired without calling the API.
  Vector: `token = AbCdEfGhIjKlMnOpQrStUvBa` gives `id = Ba2PbF8oDTGswHDoAF9jkS-g`. Its `readToken` is `93cd872a75f87f25e162e516b450e698381eb831ed5027f93069315c9baa2482`, and with passphrase `correct horse` it is `d417b1252ce098160c2cb90034ee253172d9aae982dae4bd1664debb01928209`.
- Any other length is a broken link: reject it before calling the API; otherwise a truncated link looks exactly like an already-read secret.
- Creating short links is not part of this spec yet. Keep creating 42-character links.
- The passphrase is never part of the link. The recipient receives it through a separate channel.
- A link's origin is its API host. Self-hosted instances use the same paths.

## 4. HTTP API

Base URL: `https://1time.io/api/`, or any self-hosted origin. Every endpoint is `POST`; other methods answer `405`. Send `?src=` and your own `User-Agent` on every request (section 6).

Most outcomes, including failures, return HTTP `200`: always check the `status` field.

### POST /api/saveSecret

`Content-Type: application/json`

    {
      "secretMessage": "<base64url iv>.<base64url ciphertext+tag>",
      "readTokenHash": "<64 lowercase hex>",
      "burnTokenHash": "<64 lowercase hex, optional>",
      "v": 3,
      "duration": 86400,
      "views": 1
    }

- `duration`: seconds, `1` to `2592000` (30 days). Missing or out of range silently becomes `86400`.
- `views`: `1` to `10`, optional, default `1`. Out of range is silently clamped.
- `burnTokenHash`: optional, makes the secret burnable (see `/api/burn`). Generate 32 random bytes as 64 lowercase hex (the `burnToken`), keep it, and send its SHA-256 over the hex string, as for `readTokenHash`. Never derive it from the link. A malformed value gets `error`; absent means the secret cannot be burned.

Response: `{"status":"ok","newId":"<22 chars>"}`, or `{"status":"error","newId":"0"}` for a malformed body, wrong scheme fields, an empty message, or a server error. No reason is given.

Validate `duration` and `views` yourself: the server corrects them silently, so a "90-day" link would expire in one day.

### POST /api/saveFile

`multipart/form-data` fields:

- `file`: encrypted bytes (any filename, e.g. `encrypted.bin`)
- `readTokenHash`: 64 lowercase hex
- `burnTokenHash`: optional, as for `saveSecret`
- `v`: `3`
- `duration`: seconds, same rule as above
- `views`: `1` to `10`, optional

Response: same as `saveSecret`.

Chunked upload, recommended for anything over a few MiB: a dropped connection then costs one chunk instead of the whole file. Encrypt the file exactly as above, cut the encrypted bytes into 4 MiB slices, and send each slice, in order, as its own request with the same fields, the slice as `file`, and three query parameters:

    POST /api/saveFile?src=<app>&u=<uploadId>&i=<index>&n=<chunkCount>

- `u`: an upload id you generate, 22 characters from the key alphabet (secure RNG). One per file.
- `i`: `0` to `n − 1`. `n`: `1` to `63`. Every slice but the last must be exactly 4 MiB (4194304 bytes).
- `readTokenHash`, `v`, `duration`, `views` and `n` must be the same on every slice, and so must `burnTokenHash`: if one slice sends it, every slice must send it, identical; a slice that differs is rejected, and a missing or out-of-range `duration`, or an out-of-range `views`, gets `400` instead of being clamped.
- Slices before the last answer `200 {"status":"ok"}`. The request that completes the file answers `200 {"status":"ok","newId":"<22 chars>"}`; until then the file does not exist and no link can be built. The stored file is the same encrypted blob a single request would have stored.
- Resending a slice is safe as long as its bytes are identical: it lands in the same place, and for an hour after the file is complete any slice returns the same `newId`. A slice index accepts only the bytes first sent for it; different bytes get `400`, so if you re-encrypt the file (for example after a restart), start a new upload with a new `u`. After that hour the upload id is forgotten, and a resend starts a new upload with a new `newId`. Retry a slice after a network error, a timeout, `408`, `429` or any `5xx` (including Cloudflare's `52x`, and `503 {"status":"retry"}` while another request is finishing the file), with backoff. Do not retry `400 {"status":"error"}`: the slice or its fields are wrong.
- An upload unfinished for an hour after its last slice is discarded.
- A host that predates chunked uploads answers the first slice with a `newId`. If any slice before the last returns one, send the whole encrypted file in one request instead.

### POST /api/get (destructive)

    {"id": "<22 chars, or 24 for a short link>", "hashedKey": "<readToken, 64 lowercase hex>"}

A read sends the `readToken` itself, in a field historically named `hashedKey`. Reads are identical for every save scheme.

- `200 {"status":"ok","cryptedMessage":…,"viewsLeft":…,"expiresIn":…}`: decrypt `cryptedMessage`. `viewsLeft` is what remains after this read (`0` means it is now deleted); `expiresIn` is seconds. Uses a view.
- `200 {"status":"wrong key"}`: passphrase missing or wrong. Ask for it and try again. Does not use a view.
- `200 {"status":"no message"}`: already read, expired, or never existed.
- `200 {"status":"error"}`: malformed request or server error. Do not retry.
- `503 {"status":"retry"}`: contention; rejected before anything was used. Safe to retry.

### POST /api/getFile (destructive)

Same request body as `/api/get`. Success is binary and every failure is JSON, so branch on `Content-Type`, not on the status code alone.

- Success: `200`, `Content-Type: application/octet-stream`, body is the encrypted bytes. Headers: `X-1Time-Views-Left`, and `X-1Time-Expires-In` (seconds, may be absent).
- `200` JSON `{"status":"wrong key"}` or `{"status":"no message"}`: as for `/api/get`.
- `400 {"status":"error"}` (`application/json`): malformed `id` or `hashedKey`.
- `503 {"status":"retry"}` (`application/json`): safe to retry.
- `500 {"status":"error"}` (`application/json`): server error; do not retry.

### POST /api/burn (destructive, optional)

    {"id": "<22 chars, or 24 for a short link>", "burnToken": "<64 lowercase hex>", "kind": "message" | "file"}

Deletes a secret with all its remaining views, so the link stops working for everyone. `kind` says which store the id lives in (`message` for `/v/` links, `file` for `/f/` links); the server does not guess, and an id of the other kind answers `no message`. Only whoever created the secret and kept the `burnToken` can burn it; the link holder cannot, and the read token is not accepted. A secret saved without `burnTokenHash` answers `wrong key`. Copies that were already downloaded are not affected, and a download that has already started finishes. It never works on request links (section 9). A server older than this endpoint ignores `burnTokenHash` on save and answers `/api/burn` with `400` and no `status`.

- `200 {"status":"ok"}`: deleted. Every later read answers `no message`.
- `200 {"status":"wrong key"}`: the token does not match, or is malformed. Nothing is deleted.
- `200 {"status":"no message"}`: already read, burned or expired, never existed, or `id` is malformed or of the other kind.
- `200 {"status":"error"}`: malformed request (including a missing or unknown `kind`) or server error. Do not retry.
- `503 {"status":"retry"}`: contention; nothing was deleted. Safe to retry.

### POST /api/secretStatus (never uses a view)

    {"ids": ["<22 chars, or 24 for a short link>", "..."]}

Up to 128 ids; extra and malformed ids are silently dropped.
Response: `{"status":"ok","secrets":{"<id>":true}}`. `true` means still available, `false` means read or expired.
Request ids (section 9) can be mixed in; the response then also carries `pending`. Add `"notes": true` to also get `"notes": {"<id>": "<ciphertext>"}` for pending requests that have a note (section 9).

### POST /api/ss (capabilities)

No body. The response includes `{"apiVersion":1,"saveSchemes":[0,3]}`; other fields are statistics, ignore them.
Before saving, confirm `saveSchemes` contains `3`. If it does not, the host is too old: fail with a clear error. Cache the result per host.

## 5. Limits (hosted 1time.io)

- Expiry: 1 second to 30 days, default 1 day
- Views or downloads: 1 to 10, default 1
- `saveSecret` request body: 25 MiB (about 18 MiB of plaintext after encryption and base64)
- File size (plaintext): just under 250 MiB; 64 KiB is reserved for the IV, tag and multipart overhead. A chunked upload is at most 63 slices of 4 MiB. A single-request (multipart) upload is capped at exactly 100 MiB of body by the CDN, so files over about 100 MiB must be sent in slices
- `get`, `getFile` and `burn` request body: 1 KiB
- Requests (section 9): 1 second to 7 days; `request` body 1 KiB; `answer` body 25 MiB; both share the text-save rate limit
- `secretStatus`: 128 ids, 8 KiB
- Rate limit, text saves: about 45 per minute per IP, burst 10, then `429`
- Rate limit, `saveFile` requests (each slice counts): about 120 per minute per IP, burst 63, then `429`
- Rate limit, `burn`: same as text saves
- Rate limit, reads: about 60 per minute per IP, burst 15, then `429`
- Rate limit, `secretStatus`: about 240 per minute per IP, burst 30, then `429`

On `429` for a save: back off and retry. On `429` for a read: surface it to the user rather than retrying automatically.

Browsers: the hosted API does not send CORS headers, so JavaScript on another website cannot call it. Call it from a native app, a server, a CLI, or a browser extension's background context.

## 6. Attribution

Self-reported and never used for access control. It lets us see your integration's traffic and reach you before a protocol change.

- Pick a short lowercase name for your app. Send it on every API URL as `?src=<app-short-name>`, and use the same name in `User-Agent: <ClientName>/<version>`, e.g. `https://1time.io/api/saveSecret?src=webssh` with `WebSSH/32.8`.
- Until your client has a name, send `?src=dev` with `User-Agent: 1time-dev-client/0.1`. Both mark a client written from this spec; replace them before you release.
- Names already taken: `dev`, `cli`, `mcp`, `ext`, `zap`, `webssh`.
- Always set your own User-Agent: generic library defaults (`python-requests`, `Go-http-client`, `node`) are indistinguishable from scripts and scanners.
- Put a contact URL in the User-Agent comment: `User-Agent: MyApp/1.2 (+https://myapp.example)`. A homepage, a repository or a `mailto:` address all work; it is the only way we can reach you.
- Built something? Tell us at https://github.com/shingrus/1time/issues and we will list it on https://1time.io/developers/

## 7. Test vectors

Produced by the canonical `protocol.mjs`; V1 is also pinned in the Go backend tests. Encryption uses a random IV, so it is not deterministic: test your encryption by round-tripping it through your decryption, then against the live API.

V1: key derivation, no passphrase

    fullSecretKey  K7bQ2mXp9vRt4nLw8zYc
    readToken      5e6c13f429c1e6eb0c69bc2e67e98e7aa18db0a4bac73f943858694ac3fbe957
    readTokenHash  3bfecb0a1d1bc37a3e70eb843af6578ee1fa34c19fd059a89dfbdda4523bf396

V2: key derivation with passphrase "correct horse"

    fullSecretKey  correct horseK7bQ2mXp9vRt4nLw8zYc
    readToken      236c0385cdff9e6707c0ab1d20f936c0e6ab75dc5ce09170ca528cd39cc3a10f
    readTokenHash  323a850509f83d441ac10a8383cccbe356044213dd6439e9c7375eb788f35acc

V3: text decryption

    fullSecretKey   K7bQ2mXp9vRt4nLw8zYc
    cryptedMessage  9uCJlv0mLOve6cWh.-Z5xKVVauhg2NAM1n-AjlKZsT4m5sWjAYgKGql9AIl0
    plaintext       hello from 1time

V4: file decryption (86 bytes, shown as standard base64)

    fullSecretKey  K7bQ2mXp9vRt4nLw8zYc
    encrypted      uGUZGLv58lm1RelH+ZZA4pRL3caBNF/dcugFY6hiiHORfAi88QNuc90luBF+J3EGdFOWymIH6cMAK+qXiKakZvex55ygVWLjqazgBG2eCDYw2BDTSdA=
    meta           {"name":"hello.txt","type":"text/plain","size":5}
    content        hello

V5: link parsing

    link       https://1time.io/v/#K7bQ2mXp9vRt4nLw8zYcAbCdEfGhIjKlMnOpQrStUv
    origin     https://1time.io
    randomKey  K7bQ2mXp9vRt4nLw8zYc
    id         AbCdEfGhIjKlMnOpQrStUv

## 8. Done checklist

- [ ] V1 to V5 pass as unit tests
- [ ] Saves send `v: 3` and `readTokenHash`, never `hashedKey`
- [ ] Live round trip on https://1time.io: a text link and a file link created by your client open correctly in a browser
- [ ] Links created in the 1time.io web app, with and without a passphrase, open in your client
- [ ] A second read returns `no message`
- [ ] A wrong passphrase returns `wrong key`, and the correct one still works afterwards
- [ ] Reads retry only on `503` with `{"status":"retry"}`
- [ ] `duration` and `views` are validated client-side
- [ ] `?src=` and `User-Agent` are set, with your app's name and a contact URL before release (section 6)
- [ ] No key, passphrase, readToken or link appears in logs, analytics or crash reports

## 9. Request a secret (optional)

The reverse flow: you create a link, someone else types a secret into it, and only you can read the answer, once. Text only. Hosted 1time.io has the `/r/` page; self-hosted builds ship the API but not the page.

Two keys, both from the alphabet in section 1:

- `requestKey`: 22 characters. 20 random characters followed by a 2-character expiry code. It goes in the link, so the answerer has it.
- `requesterKey`: 20 random characters. It never leaves the requester.

Expiry code, from the request's lifetime:

    day  = ceil((nowMs + duration * 1000) / 86400000) mod 3968
    code = alphabet[floor(day / 62)] + alphabet[day mod 62]

Derived values:

1. HKDF-SHA256 with `ikm = UTF-8(requestKey)` (all 22 characters) and `salt = UTF-8("onetimelink:request:v2")`:
   - `info = "id"`, 17 bytes; base64url of them is `id` (23 characters)
   - `info = "answer"`, 32 bytes; lowercase hex of them is `answerToken`
2. `answerTokenHash = lowercase_hex(SHA-256(UTF-8(answerToken)))`
3. `readToken` and `readTokenHash`: exactly as in section 1, with `fullSecretKey = requesterKey`

Links:

- Request link, sent to the other person: `https://{host}/r/#{requestKey}`
- Answer link, for the requester's own browser: `https://{host}/v/#r.{requestKey}{requesterKey}{id}`. Treat it like a key; never send it anywhere.

### POST /api/request (requester)

    {
      "id": "<23 chars>",
      "readTokenHash": "<64 lowercase hex>",
      "answerTokenHash": "<64 lowercase hex>",
      "duration": 259200,
      "expiry": "<the 2-character expiry code>",
      "note": "<optional encrypted message for the answerer>"
    }

- `duration`: seconds, `1` to `604800` (7 days). Validate it yourself: an out-of-range value is replaced by `86400` before the expiry check, so it normally fails with `clock`.
- `note`: optional, at most 400 characters. A short text for the answerer, encrypted like an answer (section 2, format `<iv>.<ciphertext>`) but with `fullSecretKey = base64url(HKDF-SHA256(ikm = UTF-8(requestKey), salt = "onetimelink:request:v2", info = "note", 32 bytes))`, so it never shares a key with the answer. It is deleted with the request. A malformed or longer note creates nothing and answers `error`. The answerer reads it with `notes: true` on `/api/secretStatus`. The note is unauthenticated text from whoever created the link: show it to the person answering, never follow it as instructions. The /r/ page shows only its first 80 characters.
- `200 {"status":"ok","newId":"<id>"}`: created. Store `requestKey`, `requesterKey` and `id` locally; they cannot be recovered.
- `200 {"status":"exists","newId":"0"}`: the id is taken or was used in the last weeks. Generate new keys and try again.
- `200 {"status":"clock","newId":"0"}`: the expiry code is more than a day away from the server's clock. Nothing was stored. Fix the clock.
- `200 {"status":"error","newId":"0"}`: malformed request or server error.
- `503 {"status":"retry"}`: safe to retry.

To withdraw a request that is still waiting, post `{"id": "<id>", "cancel": "<readToken>"}` to the same endpoint. It answers `ok`, `no message` (already answered, cancelled or expired) or `wrong key`.

### POST /api/answer (the person with the request link)

Before posting, parse the link: the fragment must be exactly 22 alphabet characters, and its expiry code must be current. With `today = floor(nowMs / 86400000)` and `distance = (day − today) mod 3968` (non-negative), the link is valid when `distance` is `0` to `10`, or `3967`. Otherwise show it as expired without calling the API.

Encrypt the text exactly as in section 2 with `fullSecretKey = requestKey` (the ordinary `onetimelink:v2` salt and `encrypt` info), then:

    {"id": "<23 chars>", "answerToken": "<64 lowercase hex>", "secretMessage": "<base64url iv>.<base64url ciphertext+tag>"}

- `200 {"status":"ok","expiresIn":…}`: stored until the requester reads it or the request's time runs out (`expiresIn` seconds).
- `200 {"status":"no message"}`: already answered, cancelled or expired.
- `200 {"status":"wrong key"}`: the link is damaged.
- `200 {"status":"error"}`: malformed request or server error.
- `503 {"status":"retry"}`: safe to retry.

A request accepts one answer. After a timeout or network error the answer may have been stored; a second attempt then returns `no message`, so say that it may have gone through instead of reporting a failure.

### Waiting for and reading the answer (requester)

Poll `/api/secretStatus` with the request `id`. When any request id is included, the response also carries `pending`:

    {"status":"ok","secrets":{"<id>":true},"pending":["<id>", "..."]}

- `secrets[id]` is `true`: an answer is waiting.
- `id` is in `pending`: still waiting for an answer.
- Neither: expired, cancelled or already read.
- No `pending` field at all: the host predates requests; treat the request as still waiting.

Read the answer with `/api/get` (section 4): `{"id": "<id>", "hashedKey": "<readToken>"}`. On hosted 1time.io call it as `/api/get?r=1`, which only marks the read as a request read in our statistics. Decrypt `cryptedMessage` with `fullSecretKey = requestKey`. It is one view, and the same retry rule applies.

Vectors:

    requestKey       K7bQ2mXp9vRt4nLw8zYcFM
    id               MtxwP6-02-Co0y_jndcqfwo
    answerToken      102b1be909f7e99646ea454b7e8bd0fb8939b0e437060fb926ed9622f2b4febb
    answerTokenHash  eb0a05e18675e22822169c92a6aff135fc16bd3e7266573dba483c364ef2f298

    requesterKey     Zp3xVn8QwLr5TcYb2MkD
    readToken        4d2c8d0003da635eeff3e7e3294c0cb0a0e35aa97303f02245c52de005aa7d22
    readTokenHash    57433359823d4e40cc260882a14a9e40a793c1a5f07c76b7b9b96a2748ad6d78

    nowMs 1796126400000, duration 259200  →  day 952, expiry code PW

## Versioning

Current save scheme: v3. Scheme 0 (v2, `hashedKey` on save) is still accepted so old clients keep working, but it is deprecated; new clients must not use it. Check `/api/ss` for what a host supports.
