# Security Audit – @faigle/node-red-contrib-azure-apps

Date: 2026-11-04 · Scope: all azure-apps nodes – `src/auth-config.*`, `src/file-config.*`, `src/file-read.*`, `src/file-write.*`, `src/file-transfer.*`, `src/directory-action.*`, `src/directory-transfer.*`, `src/directory-watch.*`, `src/email-config.*`, `src/email-read.*`, `src/email-transfer.*`, `src/email-write.*`, `src/document-intelligence.*`, `src/foundry-llm.*`, `src/ai-search-index.*`, `src/ai-search-query.*`, `src/ai-search-sync.*` · Threat model: msg/runtime data untrusted, flow author trusted.

## Summary

| ID          | Severity | Category                        | Title                                                                                                     | Status           |
| ----------- | -------- | ------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------- |
| SEC-AZAI-01 | Medium   | SSRF / Authorization            | Endpoint typed from msg sends the API key or Entra token to any host                                      | Open             |
| SEC-AZAI-02 | Medium   | Resource exhaustion             | Document Intelligence polls without deadline or poll limit; no request timeouts                           | Open             |
| SEC-AZAI-03 | Medium   | Injection / Resource exhaustion | email-read `msg.email.limit` is concatenated raw into the Graph `$top` query                              | Open             |
| SEC-AZAI-04 | Medium   | Resource exhaustion             | ai-search-sync batching re-serializes documents O(documents × batch size)                                 | Open             |
| SEC-AZST-01 | Medium   | Authorization                   | SDK response object with live credentials is copied into `msg.file.stats`                                 | Open             |
| SEC-AZST-02 | Medium   | Resource exhaustion             | file-read buffers the whole remote file with no size limit                                                | Open             |
| SEC-AZAI-05 | Low      | SSRF                            | Document Intelligence follows `Operation-Location` with the credentials, no origin/scheme check           | Open             |
| SEC-AZAI-06 | Low      | SSRF / TLS                      | Redirects forward `api-key` / `Ocp-Apim-Subscription-Key` to another origin                               | Open             |
| SEC-AZAI-07 | Low      | SSRF / Resource exhaustion      | Graph `@odata.nextLink` followed with the bearer token, no origin check or page limit                     | Open             |
| SEC-AZAI-08 | Low      | TLS                             | Document Intelligence accepts an `http://` endpoint                                                       | Open             |
| SEC-AZAI-09 | Low      | Path traversal                  | Dot-segment ids (`..`) survive `encodeURIComponent` and are normalized out of the path                    | Open             |
| SEC-AZAI-10 | Low      | Injection / Authorization       | Additional Parameters from msg replace the configured Search filter                                       | Open             |
| SEC-AZAI-11 | Low      | Resource exhaustion             | Unbounded response bodies; AI Search timeout cleared before the body is read; email nodes have no timeout | Open             |
| SEC-AZAI-12 | Low      | Authorization                   | msg-selected mailbox with tenant-wide Graph application permissions is not warned about                   | Open             |
| SEC-AZST-03 | Low      | Command injection               | `?` in a move destination injects query parameters into the rename request                                | Open             |
| SEC-AZST-04 | Low      | TLS handling                    | Connection-string endpoints bypass the HTTPS check                                                        | Open             |
| SEC-AZST-05 | Low      | Path traversal                  | Dynamic mode / msg-typed share name give msg full access to the share (documented)                        | Open (design)    |
| SEC-AZST-06 | Low      | Resource exhaustion             | Unbounded directory listings in directory-watch and directory-action                                      | Open             |
| SEC-AZAI-13 | Info     | Authorization (LLM)             | Foundry passes msg arrays verbatim, including developer/system role items                                 | Note             |
| SEC-AZAI-14 | Info     | SSRF (service side)             | Document Intelligence `auto` input sends any `http…` string as `urlSource`                                | Note             |
| SEC-AZAI-15 | Info     | Authorization (editor)          | Folder-route error text is rendered as HTML by `RED.notify`                                               | Note             |
| SEC-AZST-07 | Info     | Authorization                   | Entra mode needs privileged "backup intent" roles; full DefaultAzureCredential chain                      | Observation      |
| SEC-AZST-08 | Info     | Resource exhaustion             | No client-side request timeout; close aborts only reads and listings                                      | Observation      |
| SEC-AZST-09 | Info     | SSRF                            | msg cannot change endpoint, share or credential                                                           | Verified (guard) |
| SEC-AZST-10 | Info     | SSRF / TLS                      | Service URL of type msg and `http:` URLs are rejected before any client or token exists                   | Verified (guard) |
| SEC-AZST-11 | Info     | Path traversal                  | Dot segments in msg paths are rejected before any storage call (all five msg-driven nodes)                | Verified (guard) |
| SEC-AZST-12 | Info     | Path traversal                  | Encoded dot segments and URL metacharacters stay literal inside the share (real SDK)                      | Verified (guard) |
| SEC-AZST-13 | Info     | Path traversal                  | An author-defined JSONata path prefix cannot be escaped by msg data                                       | Verified (guard) |
| SEC-AZST-14 | Info     | Path traversal                  | A dynamic recursive delete cannot target the share root                                                   | Verified (guard) |
| SEC-AZST-15 | Info     | Authorization                   | Dynamic mode never lets msg pick a typed-input type                                                       | Verified (guard) |
| SEC-AZST-16 | Info     | Command injection               | No `fs`, `child_process`, `net` or `http(s)` use (no local disk I/O, no processes)                        | Verified (guard) |
| SEC-AZST-17 | Info     | Authorization                   | No admin/HTTP-in endpoints; all secrets are password credentials, none in `defaults`                      | Verified (guard) |
| SEC-AZST-18 | Info     | Authorization                   | The SAS signature is absent from errors, status and Catch messages                                        | Verified (guard) |
| SEC-AZST-19 | Info     | Authorization                   | The account key is never transmitted or emitted (SharedKey signature only)                                | Verified (guard) |
| SEC-AZST-20 | Info     | Resource exhaustion             | File copies move data in ranges of at most 4 MiB                                                          | Verified (guard) |
| SEC-AZST-21 | Info     | Resource exhaustion             | directory-watch lists nothing below the configured depth                                                  | Verified (guard) |
| SEC-AZST-22 | Info     | Resource exhaustion             | A directory copy or move into its own subtree is refused before any call                                  | Verified (guard) |

## Findings

### SEC-AZAI-01 – Endpoint typed from msg sends the API key or Entra token to any host

- **Severity / Category**: Medium / SSRF, Authorization
- **Location**: endpoint types include `msg` in `src/ai-search-index.js:6`, `src/ai-search-query.js:6`, `src/ai-search-sync.js:6`, `src/document-intelligence.js:4`, `src/foundry-llm.js:6`; endpoint read and used at `src/ai-search-index.js:230-245` (+ headers `:138-142`), `src/ai-search-query.js:272-278,293,394-399`, `src/ai-search-sync.js:267-273,289,301-306`, `src/document-intelligence.js:97-104,149-154,185-192`, `src/foundry-llm.js:204-208,218,255-273`. Promoted by `examples/ai-search/05 Message-driven query.json:62` (API-key auth) and `examples/foundry-llm/03 Message configuration.json:63`.
- **Precondition**: the flow author sets Endpoint to a `msg` source (or a `flow`/`global`/`jsonata` source fed from msg). msg then names the endpoint.
- **Impact**: the node sends its credential to whatever https host msg names. That is either the Azure Config API key (`api-key`, `Ocp-Apim-Subscription-Key`, or `Authorization: Bearer <key>` for Foundry) or an Entra token for `search.azure.com`, `cognitiveservices.azure.com` or `ai.azure.com`. The token works for every resource of that audience the identity can reach. No host allowlist exists, and README and the examples present the msg endpoint as a normal pattern without a warning. The only check is `https:`, and Document Intelligence does not even require that (SEC-AZAI-08).
- **Evidence**: tests `SEC-AZAI-01 [open] <node>: an endpoint from msg outside Azure receives no API key` in `test/security-ai-email_spec.js`, one per node (index, query, sync, document-intelligence, foundry). Each fails today with e.g. `POST https://attacker.example.test/indexes/idx/docs/search?... (api-key)`.
- **Recommendation**: accept msg-derived endpoints only when the host matches an allowlist. Default the allowlist to the Azure service suffixes (`*.search.windows.net`, `*.cognitiveservices.azure.com`, `*.openai.azure.com`, `*.services.ai.azure.com`, sovereign-cloud equivalents), with an opt-in setting for custom domains. Otherwise drop `msg`/`jsonata` from the endpoint types. Document the risk in README and in the examples.

### SEC-AZAI-02 – Document Intelligence polls without deadline or poll limit; no request timeouts

- **Severity / Category**: Medium / Resource exhaustion
- **Location**: `src/document-intelligence.js:241-249` (analyze POST, no timeout), `:264-291` (poll loop), `:14-26` (fixed 2 s wait)
- **Precondition**: any analysis whose status is not exactly `succeeded` or `failed`. Triggers include `canceled`, a missing or unknown status, and an operation that stays `running`. Separately, an analyze or poll request that never answers.
- **Impact**: the loop has no maximum poll count and no overall deadline. A canceled or stuck operation is polled every 2 s with the credential until Azure purges the result (typically about 24 h, roughly 43 000 requests per message). If the response keeps a non-terminal status, polling never ends. Every new message adds another loop. The `fetch` calls have no timeout, so a stalled connection holds the message until the node closes.
- **Evidence**:
    - `SEC-AZAI-02 [open] a canceled analysis ends with an error after the first poll`: today it is still polling after 10 polls.
    - `SEC-AZAI-02 [open] an analysis that never completes ends with an error within 1 h`: today it makes 1800 polls in simulated time without ending.
    - `SEC-AZAI-02 [open] an analyze request that never answers times out within 1 h`.
    - These tests use fake `setTimeout`/`Date`.
- **Recommendation**: treat every status except `notStarted`/`running` as terminal. Add a configurable overall deadline (e.g. 10 min by default) and a maximum poll count. Honor `Retry-After`. Give each request its own timeout combined with the close signal (`AbortSignal.any`).

### SEC-AZAI-03 – email-read `msg.email.limit` is concatenated raw into the Graph `$top` query

- **Severity / Category**: Medium / Injection (OData query), Resource exhaustion
- **Location**: `src/email-read.js:179-182` (value taken from msg), `:219` (`?$top=${currentLimit}`, no encoding or validation), `:236` (full JSON read)
- **Precondition**: email-read runs in dynamic mode ("load configuration from msg") and msg sets `msg.email.limit`.
- **Impact**: msg can append arbitrary Graph query options (`1&$filter=…&$select=…&$expand=…&$search=…`) and an unbounded page size. With `$expand=attachments`, a page of up to 1000 messages with inline attachment content is read into memory by a single `response.json()`. Host and path stay fixed, so the impact stays within the configured mailbox.
- **Evidence**: `SEC-AZAI-03 [open] email-read dynamic limit is a bounded integer, not raw OData`. Today the query becomes `?$top=1&$filter=isRead%20eq%20false&$select=id`. Guard `SEC-AZAI-28` shows that static mode ignores `msg.email`.
- **Recommendation**: parse the limit as an integer and reject (or clamp) anything outside 1–1000. Build the query with `URLSearchParams`. Consider a smaller cap when `downloadAttachments` is on.

### SEC-AZAI-04 – ai-search-sync batching re-serializes documents O(documents × batch size)

- **Severity / Category**: Medium / Resource exhaustion (CPU, event-loop blocking)
- **Location**: `src/ai-search-sync.js:123-153`. `buildBatches` runs `JSON.stringify` on every growing candidate batch and copies it with `[...current, document]`.
- **Precondition**: Documents come from msg (default `msg.payload`) and contain many more documents than the batch size. There is no cap on the document count.
- **Impact**: serialization work grows with documents × batchSize, so each message costs about batchSize/2 times the payload size. Measured with the same algorithm at batch size 1000, 10 000 small documents take about 1.6 s and 50 000 take about 7.3 s (about 3.8 s at the default 500). That time blocks the whole Node-RED event loop: all flows, the editor and the admin API. In the test, 2000 documents (a payload of about 188 KB) produced about 94 MB of `JSON.stringify` output before the first request.
- **Evidence**: `SEC-AZAI-04 [open] ai-search-sync serializes documents a bounded number of times`. Today it reports `serialized 94208355 chars for a 187791-char payload`.
- **Recommendation**: compute each document's serialized size once and keep a running byte total per batch, plus a fixed envelope overhead. Optionally cap documents per message, or yield between batches.

### SEC-AZST-01 – SDK response object with live credentials is copied into `msg.file.stats`

- **Severity / Category**: Medium / Authorization (credential leak into msg and debug output)
- **Location**: `src/file-read.js:284-289` (`file.stats = { ..., ...properties }`); `src/directory-watch.js:74-86` together with `:398`, `:425` and `:340` (`stats: properties`, the raw SDK result)
- **Precondition**: (a) azure-file-read with **Get Stat** enabled, or with `stat` in `msg.file.action` in dynamic mode; or (b) azure-directory-watch with default settings (every add/change event for a file or directory). Any auth mode; what leaks depends on the mode.
- **Impact**: In `@azure/storage-file-share` 12.32, `getProperties()` returns `{ ...rawResponse, _response: rawResponse._response, ... }`, so `_response` is an ordinary enumerable property, even though an SDK comment says otherwise. It holds the compat HTTP response, including `request.url` and `request.headers`. Both nodes copy it into their output:
    - Entra ID: `msg.file.stats._response.request.headers` holds `authorization: Bearer <access token>` for `https://storage.azure.com/.default`. For its whole lifetime, that token carries the identity's storage permissions for the entire account (every share, plus blobs/queues/tables where RBAC allows), not just the configured share.
    - SAS, or a connection string with `SharedAccessSignature`: `msg.file.stats._response.request.url` holds the full SAS, including `sig`.
    - Account key: only a per-request SharedKey signature leaks, which is of low value. The key itself is never sent (SEC-AZST-19).

    Because the headers object implements `toJSON()`, `JSON.stringify(msg.file)` includes the secret. The secret also appears in the Debug sidebar (for `msg.file` or the complete msg), survives `RED.util.cloneMessage`, and is persisted when the target is a flow/global context backed by a file store. Any downstream node that serializes `msg.file` forwards it: HTTP response, MQTT, e-mail, a database, an AI Search index. This contradicts README.md:732 ("Stats are a plain object of Azure properties") and README.md:822 ("Do not place SAS tokens … complete SDK request objects … in … shared logs"). The node exposes the secret by itself, with no attacker input. Whether the secret reaches an untrusted party depends on the flow, so this is rated Medium. It is High in flows that forward `msg.file` outside Node-RED.

- **Evidence**: tests `SEC-AZST-01 [open] file-read stat output carries no credential material (Entra bearer token)` and `SEC-AZST-01 [open] directory-watch events carry no credential material (SAS signature)` in `test/security-storage_spec.js`. Both run the real auth-config, file-config and SDK pipeline on a fake transport, and both currently fail ("msg.file serializes the token" / "SAS in msg.file").
- **Recommendation**: In both nodes, build `stats` from an explicit allowlist of property fields (`contentLength`, `contentType`, `etag`, `lastModified`, `fileAttributes`, `fileCreatedOn`, `fileLastWriteOn`, `fileChangeOn`, `metadata`, `fileId`, …). At the very least, drop `_response` and `body`. Make `FakeFileClient.properties()` in `test/helpers/fake-share.js` return an enumerable `_response`, as the real SDK does, so the existing tests catch regressions.

### SEC-AZST-02 – file-read buffers the whole remote file with no size limit

- **Severity / Category**: Medium / Resource exhaustion
- **Location**: `src/file-read.js:255` (`downloadToBuffer(0, undefined, …)`)
- **Precondition**: Read enabled (static) or `read` in `msg.file.action` (dynamic), and the file at the resolved path is large. In dynamic mode msg chooses the path. In any mode, anyone who can write to the share can place a large file there.
- **Impact**: When no count is given, the SDK calls `getProperties()` and then allocates `Buffer.alloc(contentLength)` up front (`node_modules/@azure/storage-file-share/dist/commonjs/Clients.js:2856-2871`), then fills the buffer with 5 parallel 4 MiB range downloads. Azure Files allows files up to 4 TiB. Node 26's `buffer.constants.MAX_LENGTH` is 2^53−1, so the allocation is attempted whatever the size. A single message can exhaust the Node-RED process (OOM or abort), taking every flow down with it.
- **Evidence**: test `SEC-AZST-02 [open] file-read refuses to buffer a file larger than a size limit`. A stub file client reports a 64 GiB file. The node issues an unbounded `downloadToBuffer` and emits the message ("an oversized file is emitted instead of refused").
- **Recommendation**: Add a maximum read size, configurable, with a default for the maintainer to choose (for example 100 MiB, as a proposal). Before downloading, check `contentLength` via `getProperties()`, or pass an explicit `count`, and fail with a clear code such as `FILE_TOO_LARGE`. Optionally add a streaming or ranged mode for large files. Copies are already chunked (SEC-AZST-20).

### SEC-AZAI-05 – Document Intelligence follows `Operation-Location` with the credentials, no origin/scheme check

- **Severity / Category**: Low / SSRF
- **Location**: `src/document-intelligence.js:257` (header taken from the remote response), `:272-276` (`fetch(operationLocation, { headers: authHeaders })`)
- **Precondition**: the analyze response returns an `Operation-Location` on another origin or on `http:`. The response may come from the configured endpoint or from a proxy or API gateway in front of it.
- **Impact**: the key (`Ocp-Apim-Subscription-Key`) or the Cognitive Services bearer token goes to that URL, in cleartext over `http:`. This is Low because whoever controls the analyze response usually already sees the credential. It still breaks the rule that credentials go only to the configured origin. It matters behind gateways that rewrite headers, and together with SEC-AZAI-08.
- **Evidence**: `SEC-AZAI-05 [open] no credential is sent to the poll URL https://collector.example.test/operations/1` and `… http://docintel.example.test/documentintelligence/operations/1`.
- **Recommendation**: require the poll URL to use https and the endpoint's origin (scheme, host and port). Otherwise fail with a clear error.

### SEC-AZAI-06 – Redirects forward `api-key` / `Ocp-Apim-Subscription-Key` to another origin

- **Severity / Category**: Low / SSRF, TLS
- **Location**: `fetch` with the default `redirect: 'follow'` at `src/ai-search-index.js:296`, `src/ai-search-query.js:416-421`, `src/ai-search-sync.js:337-342`, `src/document-intelligence.js:241-249,272-276`
- **Precondition**: the configured endpoint answers with a 3xx to another origin.
- **Impact**: on a cross-origin redirect, Node's fetch (undici) removes only `Authorization`, `Proxy-Authorization`, `Cookie` and `Host`. The custom key headers and the request body go to the redirect target, including on an https→http downgrade. I checked this against two local servers.
- **Evidence**: `SEC-AZAI-06 [open] ai-search-query does not send its api-key to a redirect target` and `SEC-AZAI-06 [open] document-intelligence does not send its key to a redirect target`. Guard `SEC-AZAI-35` confirms that an Entra bearer token is not forwarded.
- **Recommendation**: pass `redirect: 'error'` (or `'manual'` and reject) on every credentialed request. The Azure REST APIs used here do not redirect.

### SEC-AZAI-07 – Graph `@odata.nextLink` followed with the bearer token, no origin check or page limit

- **Severity / Category**: Low / SSRF, Resource exhaustion
- **Location**: `src/email-read.js:13-36` (`getGraphCollection`), `:56-61` (recursion on `childFolderCount`); `src/email-transfer.js:265-300`
- **Precondition**: a Graph response in the editor's folder-discovery routes (`/email-read/folders`, `/email-transfer/folders`) contains a `nextLink` to another host, or an endless folder tree or page chain.
- **Impact**: the tenant-wide `Mail.*` Graph application token goes to the `nextLink` host. The loop has no page limit, depth limit or timeout, so such a response chain never ends. This is Low because the first host is the hard-coded `https://graph.microsoft.com` and the routes need an editor session.
- **Evidence**: `SEC-AZAI-07 [open] /email-read/folders sends no token to a foreign nextLink` and `SEC-AZAI-07 [open] /email-transfer/folders sends no token to a foreign nextLink`.
- **Recommendation**: follow a `nextLink` only when its origin is `https://graph.microsoft.com`. Cap pages and depth, and add a timeout.

### SEC-AZAI-08 – Document Intelligence accepts an `http://` endpoint

- **Severity / Category**: Low / TLS
- **Location**: `src/document-intelligence.js:185-192`. There is no protocol check here; the other HTTP nodes reject non-https endpoints (guard `SEC-AZAI-21`).
- **Precondition**: Endpoint is configured as `http://…`, or supplied that way through a msg-typed source (SEC-AZAI-01).
- **Impact**: the key or bearer token and the document go out in cleartext, and nothing marks this as insecure.
- **Evidence**: `SEC-AZAI-08 [open] document-intelligence refuses an http:// endpoint before sending`.
- **Recommendation**: require `https:`, as `normalizeEndpoint` does in the Search nodes. If local emulators need http, make it an explicit opt-in.

### SEC-AZAI-09 – Dot-segment ids (`..`) survive `encodeURIComponent` and are normalized out of the path

- **Severity / Category**: Low / Path traversal (URL path)
- **Location**: `src/ai-search-query.js:380-383` and `src/email-read.js:219`. User and message ids have the same pattern at `src/email-read.js:40,58`, `src/email-transfer.js:453` and `src/email-write.js:203`. Related: index names are never checked against Azure naming rules, and `'` is not doubled inside the OData key in `src/ai-search-index.js:118-122` and `src/ai-search-sync.js:192-195`.
- **Precondition**: an id from msg is exactly `..` or `.`. Examples: a msg index name, `msg.email.folderId` in dynamic mode, or a msg-typed User ID.
- **Impact**: `/mailFolders/../messages` becomes `/users/{id}/messages`, so email-read reads every folder of the mailbox (Sent, Deleted, …) instead of one. `/indexes/../docs/search` becomes `/docs/search`. Other characters (`/ ? #`) stay encoded (guards `SEC-AZAI-22/23/25`), so the host and the mailbox cannot change.
- **Evidence**:
    - `SEC-AZAI-09 [open] ai-search-query index name '..' stays under /indexes/`: today the path is `/docs/search`.
    - `SEC-AZAI-09 [open] email-read folder id '..' stays under /mailFolders/`: today the path is `/v1.0/users/service%40example.invalid/messages`.
- **Recommendation**: reject ids equal to `.` or `..`, or encode the dots as `%2E`. Validate index names against `^[a-z0-9][a-z0-9-]{0,127}$`.

### SEC-AZAI-10 – Additional Parameters from msg replace the configured Search filter

- **Severity / Category**: Low / Injection, Authorization (security trimming)
- **Location**: `src/ai-search-query.js:370`. `Object.assign(requestBody, additionalParameters)` runs after filter, select, top and the other options are set.
- **Precondition**: Additional Parameters are typed from msg (as in `examples/ai-search/05`), and the author relies on a static Filter as a restriction (e.g. `tenantId eq 'a'`).
- **Impact**: msg can replace the filter, select, searchFields, top and every other option, which removes a security-trimming filter. README documents the merge ("Additional Parameters", lines 602 and 644) but does not say that it overrides the configured Filter.
- **Evidence**: `SEC-AZAI-10 [open] msg additional parameters cannot drop the configured filter`. Today the request carries `tenantId eq 'tenant-b'`.
- **Recommendation**: combine a configured filter with a msg filter as `(<configured>) and (<msg>)`, or reject overrides of configured keys. Document which one wins.

### SEC-AZAI-11 – Unbounded response bodies; AI Search timeout cleared before the body is read; email nodes have no timeout

- **Severity / Category**: Low / Resource exhaustion
- **Location**:
    - `src/ai-search-index.js:91-100,287-300`, `src/ai-search-query.js:126-135,406-428`, `src/ai-search-sync.js:155-164,333-347`: the timeout is cleared when the headers arrive, then `response.text()` runs without a limit.
    - `src/document-intelligence.js:252,279,283`.
    - `src/email-read.js:223-236`, `src/email-write.js:205-217`, `src/email-transfer.js:455-471`: no timeout at all, only abort on close.
    - `src/foundry-llm.js:268-288`: the SDK reads the full response, and its timeout applies per attempt (up to 11 attempts).
- **Precondition**: the remote service, a proxy or the network stalls after the headers, or sends a very large body. These are trusted hosts in normal operation.
- **Impact**: the message stays in flight until the node closes, and memory grows with the body size. No attacker control over msg is needed, but none of this is bounded.
- **Evidence**: `SEC-AZAI-11 [open] ai-search-query times out while the response body stalls`. Today, with a 1 s timeout, there is no output or error within 4 s.
- **Recommendation**: keep the timeout armed until the body is read (`AbortSignal.timeout` combined with the close controller). Read bodies through a size-capped reader. Add a configurable timeout to the Graph and Document Intelligence requests.

### SEC-AZAI-12 – msg-selected mailbox with tenant-wide Graph application permissions is not warned about

- **Severity / Category**: Low / Authorization
- **Location**: `src/email-config.js:5-7` (User ID types include `msg`), used at `src/email-read.js:189-193`, `src/email-write.js:88-92` and `src/email-transfer.js:411-415`. Docs: README "Configure Microsoft Graph API Permissions" (lines 34-39) and line 190. Examples: `examples/email-read/04 Message user.json:24` and `examples/email-transfer/04 Message user.json:24`.
- **Precondition**: User ID is typed `msg`, or `flow`/`global`/`jsonata` fed from msg.
- **Impact**: README tells users to grant the `Mail.Read`/`Mail.ReadWrite`/`Mail.Send` **application** permissions. With those, msg can read, move or send mail as any mailbox in the tenant (e.g. send as the CEO). The msg User ID is by design and documented, but README does not warn about this scope or mention Exchange Online RBAC for Applications or application access policies. Static mode is safe: `msg.email.userId` and `msg.userId` are ignored (guard `SEC-AZAI-26`), and the folder routes use only a static User ID (guard `SEC-AZAI-30`).
- **Evidence**: code review, plus guards `SEC-AZAI-26` and `SEC-AZAI-30`.
- **Recommendation**: add a warning to README and the node help, recommend scoping the app registration with Exchange RBAC for Applications, and consider an optional mailbox allowlist on Azure Email Config.

### SEC-AZST-03 – `?` in a move destination injects query parameters into the rename request

- **Severity / Category**: Low / Command injection (URL query injection)
- **Location**: `src/file-transfer.js:322-327` and `src/directory-transfer.js:358-363` (`rename(destinationPath, …)`). The path normalizers (e.g. `src/file-transfer.js:24-41`) reject only `.` and `..` segments.
- **Precondition**: azure-file-transfer or azure-directory-transfer running action `move` with a msg-derived destination containing `?`: either dynamic `msg.file.destination`, or a static destination typed from msg/JSONata.
- **Impact**: The SDK's `rename()` splits its argument at `?` and uses the remainder as the request query (`Clients.js:1790-1797`, `:3436-3443`). The PUT then goes to `…/share/b.txt?sec-azst-injected=1&comp=rename`, carrying attacker-chosen parameters, and it is authenticated with the node's credential (signed with SharedKey or carrying the bearer token). Limits:
    - the operation's own `comp=rename` wins;
    - host and share cannot change;
    - in SAS mode the injected query replaces the SAS, so the request fails.

    The impact is therefore limited to tampering with the rename call's parameters. `?` is never a legal Azure Files name character. All other operations encode `?` and `#` correctly (SEC-AZST-12).

- **Evidence**: test `SEC-AZST-03 [open] a move destination cannot add query parameters to the rename request` (real SDK; currently fails, showing the injected URL).
- **Recommendation**: In `normalizeAzurePath`, reject the characters Azure Files does not allow in names (`" \ / : | < > * ?` and control characters), or at least reject `?` in destinations passed to `rename`.

### SEC-AZST-04 – Connection-string endpoints bypass the HTTPS check

- **Severity / Category**: Low / TLS handling
- **Location**: `src/file-config.js:94-100`. The connection-string branch returns before `normalizeServiceUrl`, whose HTTPS check is at `:38`.
- **Precondition**: The flow author's connection string uses `DefaultEndpointsProtocol=http` or `FileEndpoint=http://…`. msg cannot influence this.
- **Impact**: The SDK uses the endpoint as given. The SAS (in the URL), SharedKey-signed requests and file contents then travel in cleartext. Bearer tokens are safe here because the SDK refuses them on `http:`. Rated Low because this is an author choice, though nothing labels it insecure.
- **Evidence**: test `SEC-AZST-04 [open] a connection-string endpoint must use HTTPS before credentials are sent` (real SDK; currently fails, showing a request to `http://…?…&sig=…`).
- **Recommendation**: After `fromConnectionString`, check that `client.url` uses `https:`. Reject anything else, unless the author makes an explicit opt-in that is clearly labeled insecure.

### SEC-AZST-05 – Dynamic mode / msg-typed share name give msg full access to the share (documented)

- **Severity / Category**: Low / Path traversal (full access by design)
- **Location**: the dynamic branches at `src/file-read.js:181-196`, `src/file-write.js:269-280`, `src/file-transfer.js:227-237`, `src/directory-action.js:248-257` and `src/directory-transfer.js:259-269`. In all five nodes, `TYPES.shareName` includes `msg`.
- **Precondition**: "Load from msg.file" is enabled, or a path or share typed input uses `msg` (or JSONata over msg data without a fixed prefix).
- **Impact**: msg can read, overwrite, append to, move and recursively delete any path in the configured share. With `shareNameType: msg`, it can do the same in any share the credential reaches. msg cannot escape the share:
    - dot segments are rejected (SEC-AZST-11);
    - encoded forms stay literal because every segment is passed through `encodeURIComponent` (SEC-AZST-12);
    - a prefix set by the author holds (SEC-AZST-13);
    - the share root cannot be deleted (SEC-AZST-14).

    README.md:822 documents this ("Path validation is not authorization … restrict who can inject share/path values").

- **Evidence**: guards SEC-AZST-11 to SEC-AZST-15. This is a design finding, so it has no open test.
- **Recommendation**: Offer an optional base directory (allowlist root) under which dynamic paths are resolved. Recommend least-privilege SAS tokens, scoped to one share and the permissions needed, in the help text.

### SEC-AZST-06 – Unbounded directory listings in directory-watch and directory-action

- **Severity / Category**: Low / Resource exhaustion
- **Location**:
    - `src/directory-watch.js:387-448`: one `getProperties` request per listed item, on every poll;
    - `src/directory-watch.js:450-456`: a full snapshot `Map` per poll;
    - `src/directory-watch.js:98`: no upper bound on depth;
    - `src/directory-watch.js:99`: a 250 ms floor on the poll interval;
    - `src/directory-watch.js:596`: the author's regex is applied to remote names;
    - `src/directory-action.js:311-337`: `list` collects the whole directory in `contents`;
    - recursion in `src/directory-action.js:128-145` and `src/directory-transfer.js:154-182` follows the depth of the remote tree.
- **Precondition**: A large share or directory (remote data). Every limit comes from the flow author; msg cannot raise any of them.
- **Impact**: The cost of each poll, in requests and memory, grows linearly with the number of items. Unless `ignoreInitial` is set, the first scan emits one message per existing file, which floods the flow on large shares. If the author writes a catastrophic `ignoredFiles` pattern, remote names can trigger ReDoS. Recursion depth is bounded only by Azure's 2048-character path limit. Timers after close are handled: close clears the poll and stability timers (`src/directory-watch.js:610-616`), and the existing suite covers this (`test/directory-watch_spec.js:228-397`).
- **Evidence**: code review. SEC-AZST-21 verifies the depth bound. There is no open test because the code has no limit to assert against.
- **Recommendation**: Add caps on the number of items per listing or poll and on depth. Take size and timestamps from the listing (`include: ['Timestamps', 'Etag']`) instead of making N `getProperties` calls per poll. Document the cost model.

### SEC-AZAI-13 – Foundry passes msg arrays verbatim, including developer/system role items

- **Severity / Category**: Info / Authorization (LLM prompt boundary)
- **Location**: `src/foundry-llm.js:50-60`
- **Precondition**: Input comes from untrusted structured data that can be an array, such as a parsed HTTP body.
- **Impact**: an array can carry `role: "developer"` or `"system"` items next to the configured Instructions, or `input_file`/`input_image` URLs that the service fetches. Model output never steers the node: no tools are sent, nothing is executed or parsed, and output goes only to the configured target (guard `SEC-AZAI-32`).
- **Recommendation**: optionally restrict msg arrays to `role: "user"` items, or document this behaviour.

### SEC-AZAI-14 – Document Intelligence `auto` input sends any `http…` string as `urlSource`

- **Severity / Category**: Info / SSRF (service side)
- **Location**: `src/document-intelligence.js:160-167`
- **Impact**: a msg string starting with `http` makes Azure fetch that URL; the Node-RED host does not. This is by design and does not expose Node-RED's network. When the payload is untrusted text, set Input type to `base64` or `buffer`.

### SEC-AZAI-15 – Folder-route error text is rendered as HTML by `RED.notify`

- **Severity / Category**: Info / Authorization (editor XSS hardening)
- **Location**: `src/email-read.html:96` and `src/email-transfer.html:110` call `RED.notify(message)`, which uses `innerHTML`. The message embeds the Graph error body (`src/email-read.js:24-27,107-112`, `src/email-transfer.js:274-277,349-353`).
- **Impact**: today the text comes from Graph or `@azure/identity`, so it is not attacker-controlled. Combined with SEC-AZAI-07 (a foreign `nextLink` host), it could inject HTML into the editor. Escape the message (`RED.utils.sanitize`, or `$('<div>').text(...)`) before showing it. Folder names are already inserted with `.text()`.

### SEC-AZST-07 – Entra mode needs privileged "backup intent" roles; full DefaultAzureCredential chain

- **Severity / Category**: Info / Authorization
- **Location**: `src/file-config.js:121` (`fileRequestIntent = 'backup'`); `src/auth-config.js:31` (`new DefaultAzureCredential()` without options); `src/file-config.js:19-45` (the service URL keeps its query string)
- **Precondition**: Entra authentication. The service URL point applies to any mode.
- **Impact**: Azure Files REST with OAuth requires the "Storage File Data Privileged Reader/Contributor" roles. These bypass file and directory ACLs, so the identity should be scoped to the share. `DefaultAzureCredential` tries, in turn, environment, workload identity, managed identity and developer CLI credentials. A SAS pasted into the service URL would be accepted and stored in node `defaults`, so it would appear in exported flows.
- **Evidence**: code review.
- **Recommendation**: Document the role requirement and how to scope it. Allow pinning the credential type (`AZURE_TOKEN_CREDENTIALS` or a managed-identity option). Reject a query string in the service URL, so a SAS can only go into the `sasToken` credential.

### SEC-AZST-08 – No client-side request timeout; close aborts only reads and listings

- **Severity / Category**: Info / Resource exhaustion
- **Location**: SDK defaults (`@azure/storage-common` `StorageRetryPolicyV2`: `tryTimeoutInMs` undefined, `maxTries` 4, exponential backoff). Only `src/file-read.js:117-127` and `src/directory-action.js:186-196` abort on close. Transfer, write and watch requests are not aborted.
- **Precondition**: The configured Azure endpoint stalls. msg cannot select the host.
- **Impact**: A hung request holds its input until the server or TCP times out. After close, results are ignored, as the existing close suites show.
- **Evidence**: code review.
- **Recommendation**: Set `retryOptions.tryTimeoutInMs` and give each call an `abortSignal` timeout. Abort in-flight requests on close in every node.

## Category review

### SSRF

**Storage nodes**

- **Endpoint source**: only `azure-file-config.serviceUrl` (types `str`/`env`, `src/file-config.js:104-116`, evaluated with an empty msg) or the connection-string credential. `getClient()` takes no msg, and each config node caches its client. Worker nodes take only the share name and paths from msg. The SDK passes share names through `encodeURIComponent` and path segments through `EscapePath`, so the URL origin never changes.
- **Credential routing**: tokens from DefaultAzureCredential, SAS and SharedKey signatures go only to the configured HTTPS host.
- **Redirects**: the SDK's redirect policy skips cross-origin redirects (`allowCrossOriginRedirects=false`) and strips `Authorization` on redirect, so a remote response cannot send credentials elsewhere.
- **Result**: no SSRF.
    - Guard SEC-AZST-09 (real SDK): msg sets `serviceUrl`, `endpoint`, `url`, `share`, `account`, `authType`, `sasToken` and `config`, both at the top level and in `msg.file`. Every request still goes to the configured origin and share, with the configured bearer token.
    - Guard SEC-AZST-10: `serviceUrlType: msg` fails with `INVALID_CONFIGURATION` and an `http:` URL fails with `INVALID_SERVICE_URL`. In both cases no client is created, no token is requested and no request is sent.

**AI Search / Document Intelligence / Foundry / email nodes**

- **Endpoint selection**: all five HTTP nodes take the endpoint from a typed input. With `msg` types, msg chooses the credentialed host (SEC-AZAI-01). In Document Intelligence dynamic mode, `msg.document` cannot change the endpoint or api-version (guard `SEC-AZAI-24`).
- **Path and query building**: Search builds paths with `new URL` and strips the endpoint's path, query and hash (`src/ai-search-*.js:19-39`). Index, model, folder, user and message ids are encoded with `encodeURIComponent`, and Document Intelligence options use `URLSearchParams` (guards `SEC-AZAI-22`, `-23`, `-24`, `-25`). Gaps: `..` ids (SEC-AZAI-09) and the raw email-read `$top` (SEC-AZAI-03).
- **Remote-chosen URLs**: `Operation-Location` (SEC-AZAI-05), Graph `nextLink` (SEC-AZAI-07) and redirects that forward custom key headers (SEC-AZAI-06) are open. `Authorization` is removed on cross-origin redirects (guard `SEC-AZAI-35`).
- **Fixed host**: all email nodes hard-code `https://graph.microsoft.com`.

### Path traversal

**Storage nodes**

- **No local filesystem**: nothing in this slice requires `fs`, and the transfer nodes copy and move only within one share (SEC-AZST-16). Remote names are therefore never written to the local disk. They reach downstream nodes only as data in `msg.file.path`.
- **msg paths**: every node converts `\` to `/`, drops empty segments and rejects `.` and `..` (`file-read.js:32-54`, `file-write.js:24-44`, `file-transfer.js:24-41`, `directory-action.js:22-51`, `directory-transfer.js:24-39`, `directory-watch.js:23-41`). Clients are built one segment at a time (`getDirectoryClient(segment)`) and the SDK encodes each segment, so `%2e%2e`, `..%2f`, `#` and `?` remain literal names inside the share. The one exception is `rename` (SEC-AZST-03).
- **Other checks**: non-string msg paths fail with `INVALID_PATH`. Create and delete cannot target the share root (`DIRECTORY_PATH_MISSING`). A directory copy or move into its own subtree fails with `INVALID_DESTINATION`.
- **Design finding**: SEC-AZST-05 (documented full share access in dynamic mode).
- **Guards**: SEC-AZST-11, SEC-AZST-12, SEC-AZST-13, SEC-AZST-14, SEC-AZST-15 and SEC-AZST-22.

**AI Search / Document Intelligence / Foundry / email nodes**

- No file in scope uses `fs`, so nothing reads or writes local paths. email-read returns attachments in msg and never writes them to disk.
- email-write accepts attachment content only as a Buffer or base64 string. An attachment with a `path` property fails, and a path string given as `content` is sent literally, never read (guard `SEC-AZAI-27`).
- In URL paths, only dot segments are an issue (SEC-AZAI-09).

### Command injection

**Storage nodes**

- **No processes**: no `child_process`, shell or interpreter. The storage modules require only `path`, `@faigle/node-red-runtime-utils` and the two Azure SDKs (SEC-AZST-16).
- **No query languages**: no query language is built from msg data. The only injection is the SDK's `rename` query split (SEC-AZST-03).
- **Prototype pollution**: msg objects are merged only with object spread (`{ ...msg.file, ...file }`), which defines own properties and never calls the `__proto__` setter. `resolveActions` reads boolean flags only. Remote `metadata` reaches the SDK as a copied object.

**AI Search / Document Intelligence / Foundry / email nodes**

- No `child_process`, `vm`, `eval` or template engine is used.
- **OData**: the email-read `$top` injection is open (SEC-AZAI-03).
- **AI Search**: filter and search are sent as JSON fields, and msg values are never concatenated into a filter. A dynamic filter must be a string, and a missing dynamic filter fails closed (guard `SEC-AZAI-34`). The Additional Parameters override is SEC-AZAI-10. Raw OData/Lucene from msg is by design when the author types those fields from msg.
- **Mail**: email-write builds Graph JSON, not MIME. CRLF in the subject stays inside the JSON, no mail headers are built, and dynamic mode cannot add from, cc or bcc (guard `SEC-AZAI-26`). The body is always sent as HTML (`src/email-write.js:190-193`), so untrusted msg content reaches recipients as HTML; this is by design.
- **Prototype pollution**: the object spreads and `Object.assign` calls (`src/ai-search-query.js:68,370`, `src/ai-search-sync.js:97,103`, `src/ai-search-index.js:61`) only affect local objects (guard `SEC-AZAI-33`).

### Resource exhaustion

**Storage nodes**

- **Open**: SEC-AZST-02 (unbounded read buffer), SEC-AZST-06 (unbounded listings), SEC-AZST-08 (no timeouts).
- **Verified**:
    - copies download and upload in ranges of at most 4 MiB (`file-transfer.js:140-144`, `directory-transfer.js:147-151`; guard SEC-AZST-20);
    - append uploads in ranges of at most 4 MiB (`file-write.js:144-148`);
    - directory-watch honors the configured depth (SEC-AZST-21).
- **After close**: watch timers, stability timers and output queues all stop (existing tests `test/directory-watch_spec.js:228-397`, `:669`, `:1368`).
- **msg controls**: msg controls no concurrency, page size, retry count or limit.

**AI Search / Document Intelligence / Foundry / email nodes**

- **Open**:
    - Document Intelligence: unbounded polling and no timeouts (SEC-AZAI-02).
    - email-read: page size and attachment expansion (SEC-AZAI-03).
    - ai-search-sync: quadratic batching (SEC-AZAI-04).
    - Unbounded bodies, body reads without a deadline, and missing Graph timeouts (SEC-AZAI-11).
    - Folder-route pagination and recursion (SEC-AZAI-07).
- **Secure**:
    - Foundry `maxRetries` (0-10) and `timeout` come only from config (guard `SEC-AZAI-32`).
    - Search timeouts and batch sizes come only from config and are validated (`src/ai-search-sync.js:291-292`, `src/ai-search-query.js:350-357`).
    - Close aborts every in-flight request in all nodes; the existing close tests cover this.

### TLS handling

**Storage nodes**

- **Verified**:
    - `normalizeServiceUrl` requires `https:` (`src/file-config.js:38`; guard SEC-AZST-10);
    - no `rejectUnauthorized`, `NODE_TLS_REJECT_UNAUTHORIZED` or custom agent is set;
    - the SDK refuses bearer tokens on `http:`;
    - msg cannot downgrade TLS.
- **Open**: SEC-AZST-04 (connection-string endpoints skip the HTTPS check).

**AI Search / Document Intelligence / Foundry / email nodes**

- No file in scope sets `rejectUnauthorized`, a custom agent or `NODE_TLS_REJECT_UNAUTHORIZED`.
- The Search nodes and Foundry reject non-https endpoints before requesting a token (guard `SEC-AZAI-21`). Graph is hard-coded to https.
- **Gaps**: Document Intelligence accepts http (SEC-AZAI-08), and redirects can downgrade to http while carrying the key (SEC-AZAI-06, SEC-AZAI-05).

### Authorization

**Storage nodes**

- **Admin surface**: no `RED.httpAdmin` or `RED.httpNode` routes in this slice (SEC-AZST-17).
- **Secrets storage**: `apiKey`, `accountKey`, `connectionString` and `sasToken` are Node-RED password credentials in both the runtime and the editor. `defaults` holds only `name`, `authType` and `accountName` (SEC-AZST-17).
- **Identity switching**: msg cannot switch the config node, the auth mode or the credential (SEC-AZST-09).
- **Errors**: the nodes' own error messages contain no secrets. The SDK's `RestError.request` is non-enumerable, and `util.inspect` redacts it. So the SAS signature does not appear in the error message, stack, status or Catch `msg.error`, including the `cause` chain of `FILE_NOT_FOUND` (SEC-AZST-18).
- **Account key**: never leaves the process (SEC-AZST-19).
- **Side note (not security)**: SDK errors for HEAD requests carry no `code` or `message`, so a 403 on stat shows the status "Configuration error".
- **Open**: SEC-AZST-01 (credentials in the emitted `stats`).
- **Info**: SEC-AZST-07.

**AI Search / Document Intelligence / Foundry / email nodes**

- **Admin routes**: `/email-read/folders` and `/email-transfer/folders` use `RED.auth.needsPermission('email-read.read' / 'email-transfer.read')`. No other node in scope registers routes (guard `SEC-AZAI-29`). The routes use only the deployed config's static User ID, ignore query parameters, and refuse a non-`str` User ID before requesting a token (guard `SEC-AZAI-30`).
- **Credentials**: they stay in the auth config's `credentials`; that node belongs to the other auditor. The nodes in scope keep no secrets in `defaults` (I checked the HTML defaults), and the examples contain only `authType`, no keys.
- **Leakage**: neither the API key nor the token appears in output msg, status or error details, including the wrapped Foundry SDK error (guard `SEC-AZAI-31`).
- **Identity selection**: the msg-chosen mailbox is SEC-AZAI-12 and the msg-chosen endpoint is SEC-AZAI-01. Related notes: SEC-AZAI-13 and SEC-AZAI-15.

### Dependency usage

**Storage nodes**

- **Trailing dots**: `allowTrailingDot` and `allowSourceTrailingDot: true` (`src/file-config.js:89-92`) make the service keep trailing-dot names literally instead of trimming them. This is the safer setting: a trimmed name could otherwise collapse into a dot segment.
- **Backup intent**: `fileRequestIntent: 'backup'` requires privileged roles (SEC-AZST-07).
- **SDK behaviors behind the findings**:
    - `getProperties()` exposes `_response` as an enumerable property (cause of SEC-AZST-01);
    - `rename()` treats `?` as the start of a query string (cause of SEC-AZST-03);
    - `downloadToBuffer` without a count allocates the full file size (cause of SEC-AZST-02).
- **Safety options**: none is disabled.

**AI Search / Document Intelligence / Foundry / email nodes**

- **Native `fetch` (undici)**: the default `redirect: 'follow'` forwards custom key headers across origins (SEC-AZAI-06). No dispatcher or proxy is configured.
- **`openai` 6.49** (`src/foundry-llm.js:268-273`): `new OpenAI({ baseURL, apiKey, maxRetries, timeout })` sets no custom `fetch` or `httpAgent` and does not use `dangerouslyAllowBrowser`. The SDK also reads the trusted env vars `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID` and `OPENAI_LOG`. Because `baseURL` is explicit, `OPENAI_BASE_URL` is not used.
- **`@azure/identity`**: used only through `auth-config`, which the other auditor covers.

## Test mocking review

**Storage nodes**

All existing tests for this slice run offline. None needs real credentials, the network, Docker, binaries or an env-gated integration run. The orchestrator's guarded baseline (`baseline/azure-apps.guarded.log`, 819 passing) produced no `net.jsonl`, so there were zero non-loopback connect or DNS attempts. The new spec also made no attempts, including with its open tests un-skipped.

**Gap**: the fakes return plain property objects without the SDK's enumerable `_response`. The existing tests never run the real SDK pipeline (URL encoding, SAS appending, auth policies, error and response objects); the real `file-config` only ever ran against constructor facades. That is why the existing suite could not see SEC-AZST-01 or SEC-AZST-03. `test/security-storage_spec.js` adds a harness with the real SDK in which only the transport is replaced (`fakeFilesService` at `:48`, `realConfigModules` at `:124`).

| External dependency                                    | How tests replace it                                                                                                                            | file:line                                                                                                                                                                                                                                                                                          | Network guard result |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Azure Files SDK clients (service/share/directory/file) | In-memory `FakeShareServiceClient` behind a stub `azure-file-config` (`fakeConfigNode`)                                                         | `test/helpers/fake-share.js:32`, `:481`, `:500`; used at `test/file-read_spec.js:33`, `test/file-write_spec.js:30`, `test/file-transfer_spec.js:30`, `test/directory-action_spec.js:30`, `test/directory-transfer_spec.js:30`, `test/directory-watch_spec.js:37`, `test/storage-close_spec.js:117` | No attempts          |
| Real `file-config` + SDK constructor                   | vm-loaded module whose `require('@azure/storage-file-share')` returns a facade that records the URL and returns the fake service (owner-fenced) | `test/typed-inputs-runtime_spec.js:61-79`, `:84-100`                                                                                                                                                                                                                                               | No attempts          |
| `auth-config` / `DefaultAzureCredential`               | Fake auth config with a constant key/token/credential; the examples test loads the real auth-config with an identity facade                     | `test/typed-inputs-runtime_spec.js:113-123`, `test/helpers/close.js:166-180`, `test/examples_spec.js:121-135` with `test/helpers/load-module.js`                                                                                                                                                   | No attempts          |
| Real SDK pipeline (new)                                | Real SDK with its `httpClient` option set to an in-process fake service; constant Entra token                                                   | `test/security-storage_spec.js:48`, `:124`                                                                                                                                                                                                                                                         | No attempts          |
| `git`, `npm`, `npx` (pre-commit hook)                  | Fake executables in an `mkdtemp` fixture                                                                                                        | `test/pre-commit_spec.js:14-50`                                                                                                                                                                                                                                                                    | No attempts          |
| Editor HTML                                            | `vm` with a stub `RED`/`$`                                                                                                                      | `test/editor_spec.js:22-34`, `test/typed-inputs-editor_spec.js`                                                                                                                                                                                                                                    | No attempts          |
| Browser (Playwright visual tests)                      | Not part of `npm test`: the glob `test/**/*_spec.js` does not match `test/visual/*.spec.js`. Owned by a separate session.                       | `test/visual/`                                                                                                                                                                                                                                                                                     | Not run              |

**AI Search / Document Intelligence / Foundry / email nodes**

Existing tests that cover the audited nodes, and how they replace each external dependency:

| External dependency                           | How tests replace it                                                                                                                          | File:line                                                                                                                                            | Network guard result                      |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Azure AI Search REST (index/query/sync)       | Global `fetch` fence + per-test fake fetch (abort-aware, held replies)                                                                        | `test/helpers/close.js:118-157`; `test/ai-search-close_spec.js:60-62`                                                                                | No non-loopback attempt (no `net.jsonl`)  |
| Azure AI Search REST (typed inputs, examples) | `fetch` bound lexically into each module via `vm.compileFunction`; owner-checked fence / mock router                                          | `test/typed-inputs-runtime_spec.js:37-45,84-104`; `test/examples_spec.js:37-118,160`; `test/helpers/load-module.js:333-354`                          | None                                      |
| Document Intelligence REST                    | Same fence/fake fetch (202 + `Operation-Location` on `fake.invalid`); examples mock router with a real 2 s poll                               | `test/document-intelligence-close_spec.js:23-45`; `test/examples_spec.js:74`                                                                         | None                                      |
| Microsoft Graph (email nodes)                 | Fake fetch behind the fence; examples mock router for `graph.microsoft.com`                                                                   | `test/email-close_spec.js:60-73`; `test/examples_spec.js:41`                                                                                         | None                                      |
| Azure Foundry (OpenAI SDK)                    | Real SDK with `globalThis.fetch` replaced; fence + spy on `Responses.prototype.create`; SDK facade                                            | `test/foundry-llm_spec.js:73-92`; `test/foundry-llm-close_spec.js:40-58`; `test/typed-inputs-runtime_spec.js:47-60`; `test/examples_spec.js:137-155` | None                                      |
| Entra ID / `DefaultAzureCredential`           | Fake `azure-auth-config` node returning constants, or an `@azure/identity` override                                                           | `test/helpers/close.js:248-261`; `test/foundry-llm_spec.js:20-31`; `test/typed-inputs-runtime_spec.js:113-120`; `test/examples_spec.js:121-127`      | None                                      |
| Editor HTML                                   | Parsed with `node:vm` and a stubbed `RED`                                                                                                     | `test/editor_spec.js`; `test/typed-inputs-editor_spec.js`                                                                                            | None                                      |
| New security tests                            | Stubbed `globalThis.fetch` (restored after the suite); 127.0.0.1 servers + native fetch for redirect/stall cases; sinon fake timers for polls | `test/security-ai-email_spec.js` (`stubFetch`, `useNativeFetch`, `withFakeClock`)                                                                    | None (also with the open tests unskipped) |

Conclusion: every external service of the package is replaced in the tests: Azure Files (in-memory fake share, SDK facades and, in the new storage spec, the real SDK on a fake transport), Azure AI Search, Document Intelligence and Microsoft Graph (fetch fences, lexically injected fetch or stubbed `globalThis.fetch`), Foundry/OpenAI (stubbed fetch, SDK facade or spy) and Entra ID (fake auth config or an `@azure/identity` override); the pre-commit hook uses fake executables. No test needs real credentials, network access, Docker, binaries or env-gated integration runs. The orchestrator's guarded baseline run (819 passing) produced no `net.jsonl` for azure-apps, and both new security specs made no non-loopback attempt, also with their open tests un-skipped. Gaps: the storage fakes do not reproduce the SDK's enumerable `_response` (why SEC-AZST-01 went unnoticed); the close tests' fetch fence replaces `globalThis.fetch` permanently for the rest of the mocha process (by design, with a stray-request assertion); `test/examples_spec.js` waits for the real 2 s Document Intelligence poll; the Playwright visual tests are not part of `npm test`.

## Dependencies

`npm audit` was run on 2026-11-04 against the committed `package-lock.json`: 66 advisories in
total. The lockfile was **not** changed. A concurrent session is editing `package.json` and dev
dependencies in this package, so dependency fixes are deferred until that work lands.

**Shipped runtime tree** (`dependencies`): 2 advisories (2 high), all from one issue: `@azure/msal-node` 5.0.0-beta.0 - 7.0.2 ([GHSA-xcx6-jx8p-x3h5](https://github.com/advisories/GHSA-xcx6-jx8p-x3h5), "authorization code flow may disclose parameters to an attacker-controlled endpoint"), pulled in through `@azure/identity` (via @azure/identity). This package does not use the authorization-code flow:

- `auth-config` uses `DefaultAzureCredential` (environment, workload identity, managed identity, developer CLIs). None of these use the authorization-code flow.
- Exploitability is therefore low, but the shipped dependency tree should still be updated.

The fix is `@azure/identity` ≥ 4.14.1 (which depends on `@azure/msal-node` ^7.1.0). It stays within the declared range.

**Dev / host tree**: 64 advisories (1 critical, 13 high, 46 moderate, 4 low), all reached through the `node-red@5.0.6` devDependency locked in this package. npm counts them even with `--omit=dev`, because `@faigle/node-red-runtime-utils` declares `node-red` as a peer, so npm also flags the helper itself. The most severe:

- `proxy-addr` 2.0.7: critical IP spoofing (fixed in 2.0.8).
- High: `node-red` / `@node-red/*`, `undici`, `multer`, `body-parser`, `follow-redirects`, `axios`, `brace-expansion`.

These packages are not shipped (the `files` whitelist contains no `node_modules`, and Node-RED is
the host), but the advisories still matter in two places:

- In the test environment.
- On every Node-RED host this package runs on. The nodes' `jsonata` typed inputs are evaluated by
  the host's `@node-red/util`. Under this audit's threat model only the flow author writes
  expressions, but msg data flows into them. Run on Node-RED ≥ 5.0.8 (or ≥ 4.1.16 on the 4.x
  line), and consider raising the documented minimum accordingly.

**Fix (deferred, run once the concurrent dev-dependency work is done)**:

```sh
npm update @azure/identity     # → 4.14.1, @azure/msal-node ^7.1.0
npm update node-red            # devDependency ^5.0.1 → 5.0.9 (newest 5.x)
npm audit && npm test
```

`npm audit fix --dry-run` currently aborts with `EALLOWREMOTE`. npm 12.2.1's default
`allow-remote=none` refuses the `npm` tarball that `@node-red/registry` depends on. If the
targeted updates above hit the same error, deciding whether to relax `allow-remote` for that
install is a maintainer decision. It was not changed during this audit.
