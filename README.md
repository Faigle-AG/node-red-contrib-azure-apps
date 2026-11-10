# @faigle/node-red-contrib-azure-apps

Node-RED nodes for Azure Files, Microsoft Graph mail, Azure Document Intelligence, Azure AI Foundry models and Azure AI Search.

## Install

Run in your Node-RED user directory (typically `~/.node-red`):

```bash
npm install @faigle/node-red-contrib-azure-apps
```

Requires Node.js 20 or later, Node-RED 4 or 5, and access to the Azure resources you use.

### Authentication

All nodes authenticate through an **Azure Auth Config** (`azure-auth-config`). With **Microsoft Entra ID** it uses `@azure/identity`'s `DefaultAzureCredential`, so the same flow runs locally (environment variables or `az login`) and in Azure (managed or workload identity). Outside Azure, put a service principal into `~/.node-red/.env`:

```env
AZURE_TENANT_ID="your-directory-tenant-id"
AZURE_CLIENT_ID="your-application-client-id"
AZURE_CLIENT_SECRET="your-client-secret-value"
```

and load it at the top of `~/.node-red/settings.js` with `require('dotenv').config();`, then restart Node-RED. In production, pin one credential type under **Advanced → Credential** (see [Configuration nodes](#configuration-nodes)).

Grant the identity only what its nodes need:

| Nodes                 | Permission or role                                                                                                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| email-read            | Graph application permission `Mail.Read`, admin consent                                                                                                                                                   |
| email-transfer        | Graph application permission `Mail.ReadWrite`, admin consent                                                                                                                                              |
| email-write           | Graph application permission `Mail.Send`, admin consent                                                                                                                                                   |
| document-intelligence | **Cognitive Services User** on the resource (or an API key)                                                                                                                                               |
| foundry-llm           | **Foundry User** on the Foundry account or project (or an API key)                                                                                                                                        |
| ai-search-query       | **Search Index Data Reader** (or a query/admin key)                                                                                                                                                       |
| ai-search-sync        | **Search Index Data Contributor** (or an admin key)                                                                                                                                                       |
| ai-search-index       | **Search Service Contributor** (or an admin key)                                                                                                                                                          |
| Azure Files nodes     | Entra ID: **Storage File Data Privileged Reader** or **Privileged Contributor**, scoped to one share (`.../fileServices/default/fileshares/<share>`). Or a storage account key, connection string or SAS. |

Entra tokens are requested for `https://ai.azure.com/.default` (Foundry) and `https://search.azure.com/.default` (AI Search). Graph application permissions are tenant-wide; see [Security](#security).

## Configuration nodes

**azure-auth-config**: shared credentials.

| Option               | Description                                                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication       | `entra` (default), `apiKey` (AI Search, Document Intelligence, Foundry), `accountKey` + Account Name, `connectionString` or `sas` (Azure Files). Secrets are Node-RED credentials. |
| Advanced: Credential | Entra only. `default` (full `DefaultAzureCredential` chain, including developer sign-ins), `managedIdentity`, `workloadIdentity` or `environment` (service principal).             |
| Advanced: Client ID  | Optional user-assigned managed identity client ID for `managedIdentity`.                                                                                                           |

**azure-file-config**: Azure Files service for the file and directory nodes.

| Option                 | Description                                                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication         | An azure-auth-config.                                                                                                                             |
| File Service URL       | `str` or `env`: `https://<account>.file.core.windows.net` or the account name; not needed with a connection string. No query string or user info. |
| Advanced: Timeout (ms) | Longest single storage request including SDK retries, default `300000`, `0` = no limit (`TIMEOUT`).                                               |

**azure-email-config**: mailbox for the three email nodes. Graph requires Entra ID.

| Option            | Description                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Authentication    | An azure-auth-config.                                                                                                                                                                            |
| Mailbox           | UPN or object ID; `msg`, `flow`, `global`, `str`, `jsonata` or `env`, resolved per message (for `msg.mailbox` select `msg` and enter `mailbox`). The editor folder picker needs a literal `str`. |
| Advanced: Allowed | Mailboxes the email nodes may use, separated by commas, semicolons or spaces, case-insensitive; `*@contoso.com` allows a domain. Others fail with `MAILBOX_NOT_ALLOWED`. Empty allows any.       |

## Common behavior

- **Typed fields**: value fields accept `msg`, `flow`, `global`, `str`, `jsonata` and `env` unless noted; output targets accept `msg`, `flow` and `global` (enter `payload`, not `msg.payload`). Unsupported type tags in imported flows fail before any request (value fields with `INVALID_CONFIGURATION`).
- **Dynamic mode** ("Load configuration from msg.…") replaces the static operation fields with `msg.file`, `msg.email` or `msg.document`. The connection, share name and output target stay as configured.
- **Errors** go to Catch nodes (`msg.error.message`, `msg.error.code`); nothing is sent on the output.
- **Close / redeploy** aborts pending HTTP, SDK, read and listing requests and suppresses late output. Mutating storage calls already in flight finish; a multi-step action stopped by close after a confirmed change reports `NODE_CLOSING`. Nothing that Azure already accepted is rolled back.
- **Endpoints from runtime data** (AI Search, Document Intelligence, Foundry): a `str` or `env` endpoint is not restricted. An endpoint from `msg`, `flow`, `global` or JSONata must be on an Azure host of that service, or listed under **Allowed Hosts**, else `ENDPOINT_NOT_ALLOWED` before a token is requested.
- **Credentialed HTTP requests** (AI, Search and email nodes) refuse redirects (`REDIRECT_NOT_ALLOWED`), keep the timeout armed until the body is read (`REQUEST_TIMEOUT`) and cap the body at **Max Response (MiB)** (`RESPONSE_TOO_LARGE`, `0` = no limit). Endpoints with `user:password@` are rejected.
- **Advanced section**: the options added for these safeguards sit in a collapsed **Advanced** section at the bottom of each dialog, which opens by itself when one differs from its default. `msg` can never change them.

The shared Advanced options of the AI Search, Document Intelligence and Foundry nodes:

| Option               | Default  | Description                                                                                                                                          |
| -------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Allowed Hosts        | empty    | Extra hosts for a runtime endpoint: exact (`search.contoso.com`) or wildcard (`*.contoso.com`, subdomains only), separated by commas, `;` or spaces. |
| Only the hosts above | off      | Drop the Azure default hosts and accept only the listed ones.                                                                                        |
| Max Response (MiB)   | per node | Response body cap, `0` = no limit.                                                                                                                   |

Default hosts: AI Search `*.search.windows.net`, `*.search.azure.us`, `*.search.azure.cn`. Document Intelligence `*.cognitiveservices.azure.{com,us,cn}`, `*.services.ai.azure.com`, `*.api.cognitive.microsoft.{com,us}`, `*.api.cognitive.azure.cn`. Foundry `*.openai.azure.{com,us}`, `*.services.ai.azure.com`, `*.cognitiveservices.azure.{com,us,cn}`. Custom domains and other sovereign clouds must be listed.

## Optional results and migration

Every worker's **Output** fieldset selects optional `msg`, `flow` or `global` destinations. Enter
`file`, not `msg.file`, for a message property. Blank, whitespace-only or absent targets suppress
writes, not operations, forwarding or standard errors. A watcher with no target still emits an
empty trigger message (Node-RED may add `_msgid`). Target defaults below are **new-node suggestions**,
not runtime fallbacks. Only an existing object at the selected destination is merged where the node
merges metadata; unrelated message fields are not copied into it.

Existing flows must explicitly select destinations to retain their intended layout:

| Nodes                                                         | Result configuration keys                                     | Familiar explicit message destination                        |
| ------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------ |
| file-read, file-transfer, directory-transfer, directory-watch | `target/targetType`                                           | `file`                                                       |
| file-write                                                    | `output/outputType` (existing `target` remains the file path) | `file`                                                       |
| directory-action                                              | `property/propertyType`                                       | `file` (complete object, not a boolean plus hidden metadata) |
| email-read                                                    | `output/outputType`                                           | `emails`                                                     |
| email-write, email-transfer                                   | `target/targetType`                                           | `email`                                                      |
| document-intelligence                                         | `output/outputType`                                           | `analysis`                                                   |
| foundry-llm, all three ai-search nodes                        | `output/outputType`                                           | `payload`                                                    |

Foundry and Search also offer independent `metadataTarget/metadataTargetType` destinations. Select
`foundry`, `azureSearchIndex`, `azureSearch` or `azureSearchSync` explicitly for their former metadata
locations. Raw response inclusion only affects the selected metadata destination. There are no
reserved former metadata paths, but active primary/metadata destinations must not overlap within
the same scope/context store. Message-dependent indexes are resolved before requests; invalid
active destinations fail with `INVALID_CONFIGURATION` before effects. A metadata-only Foundry
request accepts a textless response. Search Sync's document failures still reach Catch even when
both destinations are disabled.

Create/delete/transfer results include `success`; update consumers of former standalone booleans
and split directory metadata. Blank outputs do not disable operations such as sending mail or
deleting files. The **Advanced** fieldsets display missing limits using their runtime defaults,
preserving explicit zero/false values and custom settings.

## Azure Files nodes

The six storage nodes work on **Azure Files shares** (not Blob or Table storage) through an azure-file-config. Paths are relative to the share: backslashes become `/`, empty segments are dropped, and `.`/`..` segments or names with `" \ : | < > * ?` or control characters fail with `INVALID_PATH`. Share names may contain only letters, digits and hyphens (`INVALID_SHARE_NAME`). Source and destination always use the same share. Path metadata in outputs: `filetype`, `path`, `dir`, `base`, `name`, `ext`.

Dynamic `msg.file` requests:

| Node               | Actions                    | Fields                                                          |
| ------------------ | -------------------------- | --------------------------------------------------------------- |
| file-read          | `read`, `exists`, `stat`   | `action` (string, array or `{read: true}`), `path`              |
| file-write         | `write`, `append`          | `action`, `path`, `data`, `createDir`                           |
| file-transfer      | `copy`, `move`, `delete`   | `action`, `source`, `destination` (not for delete), `createDir` |
| directory-action   | `create`, `delete`, `list` | `action`, `path` (empty lists the share root), `recursive`      |
| directory-transfer | `copy`, `move`             | `action`, `source`, `destination`, `recursive`                  |

`createDir` and `recursive` are enabled only by literal `true`.

```js
// file-read, Load configuration from msg.file enabled
msg.file = { action: ['read', 'exists', 'stat'], path: 'in/report.txt' };
```

Storage Advanced options (all from configuration only, `0` = no limit, a node saved before them gets the default):

| Option         | Nodes                                                                      | Default           | Effect                                                                                                                                                                   |
| -------------- | -------------------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Base directory | file-read, file-write, file-transfer, directory-action, directory-transfer | empty (off)       | Every path must lie below it (exact, case-sensitive), else `PATH_OUTSIDE_BASE`. List and Create also accept the base itself; it can never be deleted, moved or replaced. |
| Max size (MiB) | file-read                                                                  | `16`              | Checked from the file properties before the download (`FILE_TOO_LARGE`).                                                                                                 |
| Max items      | directory-action (List), directory-watch (per poll)                        | `100000`, `10000` | More entries fail with `TOO_MANY_ITEMS`.                                                                                                                                 |
| Max depth      | directory-action (recursive delete), directory-transfer (copy)             | `64`              | Deeper trees fail with `TOO_DEEP`; items already processed stay processed.                                                                                               |

Common errors: `AZURE_CONFIG_MISSING`, `SHARE_NAME_MISSING`, `FILE_MISSING`, `ACTION_MISSING`/`INVALID_ACTION`, `*_PATH_MISSING`, `INVALID_PATH`, `INVALID_SHARE_NAME`, `PATH_OUTSIDE_BASE`, `INVALID_SERVICE_URL`, `TIMEOUT`, `INVALID_CONFIGURATION` (bad limit or base directory). Azure SDK errors (permissions, throttling, not found) pass through. The nodes are not transactional: tree copies, recursive deletes and chunked writes can complete partially, so inspect the share before retrying.

### azure-file-read

Reads a file, checks whether it exists, and/or returns its properties. **Read** fails with `FILE_NOT_FOUND` for a missing file; **Check Exists** alone returns `exists: false` and **Get Stat** alone returns `stats: null`.

- **Output**: path metadata plus `data` (Buffer), `exists` and `stats` merged into **Target** (default `msg.file`). `stats` is a plain allowlisted copy of the file properties (size, `mtime`/`ctime` aliases, content headers, ETag, times, metadata, SMB attributes, lease and copy status).

| Option                                   | Default     | Description                   |
| ---------------------------------------- | ----------- | ----------------------------- |
| Share name                               |             | Typed share name.             |
| Actions                                  | all on      | Read, Check Exists, Get Stat. |
| Source path                              |             | File path in the share.       |
| Target                                   | `file`      | Output property.              |
| Advanced: Base directory, Max size (MiB) | empty, `16` | See the storage table.        |

### azure-file-write

Writes or appends data to a file. Data may be a string, Buffer, ArrayBuffer/view or JSON-serializable object; other scalars are converted to text. Missing dynamic data fails with `DATA_MISSING`.

- **Output**: `action`, `success: true` and path metadata at the optional result **Target**. No implicit `msg.file` write occurs.

| Option                   | Default          | Description                                                           |
| ------------------------ | ---------------- | --------------------------------------------------------------------- |
| Action                   | `write`          | `write` replaces or creates the file, `append` appends or creates it. |
| Destination path         |                  | File path in the share.                                               |
| Data                     | `msg: file.data` | Also accepts `json` and `bin` (for example `[104,105]`).              |
| Create parent folders    | on               | Creates missing parent directories.                                   |
| Advanced: Base directory | empty            | See the storage table.                                                |

### azure-file-transfer

Moves/renames, copies or deletes a file within one share. Delete of a missing file succeeds with `deleted: false` in the selected result; identical source and destination succeed without a storage call.

- **Output**: `action`, `success: true`, `source`, `destination` and path metadata at the optional **Target**; Delete also includes `deleted`.

| Option                   | Default | Description                          |
| ------------------------ | ------- | ------------------------------------ |
| Action                   | `move`  | Move / Rename, Copy or Delete.       |
| Source path              |         | Source file.                         |
| Destination path         |         | Target file (ignored for Delete).    |
| Create parent folders    | on      | Creates missing destination parents. |
| Advanced: Base directory | empty   | Applies to source and destination.   |

### azure-directory-action

Creates, deletes or lists a directory. List is not recursive and returns metadata objects, not names.

- **Output**: every action writes `{action, success: true, ...metadata}` to the optional **Target**. Delete adds `deleted`; List adds `contents: [metadata, ...]`. There is no separate implicit `msg.file` write.

| Option                                         | Default               | Description                                                         |
| ---------------------------------------------- | --------------------- | ------------------------------------------------------------------- |
| Action                                         | `list`                | Create, Delete or List Contents.                                    |
| Source path                                    |                       | Directory; empty lists the share root (required for create/delete). |
| Create parent folders (Recursive)              | on                    | Create: missing parents. Delete: remove children.                   |
| Target                                         | `msg: file`           | Output property.                                                    |
| Advanced: Base directory, Max items, Max depth | empty, `100000`, `64` | See the storage table.                                              |

### azure-directory-transfer

Copies or moves a directory within one share. Copy requires **Recursive** (`RECURSIVE_REQUIRED`); a destination inside the source fails with `INVALID_DESTINATION`; identical paths forward the message with any configured successful result, without a storage call.

- **Output**: transfer metadata and `success: true` at the optional **Target**; copy adds `copied: {files, directories}`.

| Option                              | Default     | Description                                                         |
| ----------------------------------- | ----------- | ------------------------------------------------------------------- |
| Action                              | `move`      | Move / Rename or Copy.                                              |
| Source path, Destination path       |             | Directories in the share.                                           |
| Create target parents (Recursive)   | on          | Required for Copy; for Move it creates missing destination parents. |
| Advanced: Base directory, Max depth | empty, `64` | See the storage table.                                              |

### azure-directory-watch

Polls a directory (Azure Files has no change events) and emits add, change and delete events. It has no input, so share and source accept `flow`, `global`, `str`, `jsonata` and `env`. It is not a durable change stream: changes between polls can be missed, and events lost to output failures are not replayed.

- **Output**: an event object in **Target** (default `msg.file`) with `action`, `filetype`, watched `source`, `path`, path metadata and `stats` (same copy as file-read without the aliases; `null` on delete).

| Option                          | Default       | Description                                                                              |
| ------------------------------- | ------------- | ---------------------------------------------------------------------------------------- |
| Source path                     | share root    | Directory to watch.                                                                      |
| Events / Types                  | Add; Files    | Add, Change, Delete; Files, Directories.                                                 |
| Ignore pattern                  |               | Regex on entry names. An invalid pattern is reported once and polling does not start.    |
| Depth                           | `0`           | Subdirectory levels to scan (`0` = direct children).                                     |
| Poll interval                   | `5000` ms     | Delay after a poll before the next, minimum `250`.                                       |
| Await write finish / Threshold  | on, `2000` ms | Holds file Add/Change until ETag, size and write times stay unchanged for the threshold. |
| On start ignore files in folder | off           | Treat the first poll as baseline without Add events.                                     |
| Advanced: Max items             | `10000`       | Most entries one poll may track (`TOO_MANY_ITEMS`).                                      |

Each poll costs about one request per tracked entry plus one per directory page; keep watched trees small or the interval long. Errors are reported once per outage; failed polls back off (`P`, `2P`, `4P`… up to 60 s or `P`).

## Email nodes

All three use an azure-email-config for the mailbox and Microsoft Graph. User, folder and message IDs `.` and `..` are refused (`INVALID_USER_ID`, `INVALID_FOLDER_ID`, `INVALID_MESSAGE_ID`). Advanced options: **Timeout (ms)** (default `120000`) and **Max Response (MiB)**, both `0` = no limit.

The folder dropdowns of email-read and email-transfer load the full folder tree (nested and hidden) from a deployed Email Config with a literal `str` Mailbox, through admin endpoints protected by the node's read permission. Discovery follows `nextLink`s only on `https://graph.microsoft.com` and stops after 500 requests, 32 levels, 10000 folders or 120 s.

### azure-email-read

Reads messages from a mail folder.

- **Input (dynamic)**: `msg.email.folderId` (default `inbox`), `folderName`, `limit`, `downloadAttachments`.
- **Output**: `{action: 'read', userId, folderId, folderName, count, list}` in **Target** (default `msg.emails`); `list` holds the Graph message objects.

| Option                       | Default  | Description                                                   |
| ---------------------------- | -------- | ------------------------------------------------------------- |
| Mail Folder                  | Inbox    | Folder ID from the dropdown.                                  |
| Email Count                  | `10`     | Integer 1–1000, also for `msg.email.limit` (`INVALID_LIMIT`). |
| Include Attachments          | on       | Expands attachments.                                          |
| Target                       | `emails` | Output property.                                              |
| Advanced: Max Response (MiB) | `100`    | Response cap.                                                 |

### azure-email-write

Sends an HTML or plain-text email from the configured mailbox.

- **Input (dynamic)**: `msg.email.to`, `subject`, `body`, `attachments`.
- **Output**: the optional **Target** receives `{action: 'write', success: true, status: 'sent', userId, to, subject, attachmentsCount}`.

| Option                       | Default                                 | Description                                                                                   |
| ---------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------- |
| To                           | `msg: email.to`                         | Comma-separated addresses, a `{address, name}` object or an array of them (also `json`).      |
| Subject, Body                | `msg: email.subject`, `msg: email.body` | Body is sent as HTML.                                                                         |
| Attachments                  | `msg: email.attachments`                | `[{name, content}]`, content as Buffer or Base64; `msg`, `flow`, `global`, `json`, `jsonata`. |
| Advanced: Max Response (MiB) | `16`                                    | Response cap.                                                                                 |

### azure-email-transfer

Moves a message to another folder.

- **Input (dynamic)**: `msg.email.messageId`, `destinationId` (folder ID or well-known name such as `archive`), optional `destinationName`.
- **Output**: the optional **Target** receives `{action: 'transfer', success: true, userId, messageId, destinationId, destinationName, apiResponse}`. `apiResponse` is the moved Graph message, including its new ID.

| Option                       | Default                | Description                                   |
| ---------------------------- | ---------------------- | --------------------------------------------- |
| Message ID                   | `msg: email.messageId` | Graph message `id` (not `internetMessageId`). |
| Dest. Folder                 | Archive                | Folder from the dropdown.                     |
| Advanced: Max Response (MiB) | `16`                   | Response cap.                                 |

## AI nodes

### azure-document-intelligence

Analyzes a document with the Document Intelligence REST API `2024-11-30`: submits it, polls the operation and returns the result. Use the resource endpoint only (`https://<resource>.cognitiveservices.azure.com/`, `https` required). `prebuilt-document` does not exist in v4: use `prebuilt-layout` with feature `keyValuePairs`.

- **Input (dynamic)**: `msg.document` with `modelId`, `data`, `inputType`, `outputContentFormat`, `pages`, `locale`, `stringIndexType`, `features`, `queryFields`, `outputOptions`.
- **Output**: `{action: 'analyze', status: 'succeeded', modelId, analysis}` in the optional **Target** (new-node suggestion `msg.analysis`).

| Option                                                            | Default             | Description                                                                                                 |
| ----------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------- |
| Endpoint, Model                                                   | `prebuilt-document` | Model ID such as `prebuilt-layout`, `prebuilt-read`, `prebuilt-invoice` or a custom model.                  |
| Source                                                            | `msg: payload`      | URL, Base64 string or Buffer.                                                                               |
| Input Format                                                      | `auto`              | `auto`, `buffer`, `base64`, `url`. Auto sends any string starting with `http` as a URL that Azure fetches.  |
| Content Format                                                    | `text`              | `text` or `markdown`.                                                                                       |
| Pages, Locale, String Index, Features, Query Fields, Add. Outputs |                     | Optional analysis parameters (`features` such as `keyValuePairs`, `queryFields`; outputs `pdf`, `figures`). |
| Advanced: Request (ms)                                            | `120000`            | Each request including its body (`REQUEST_TIMEOUT`).                                                        |
| Advanced: Analysis (ms)                                           | `600000`            | Whole analysis (`ANALYSIS_TIMEOUT`).                                                                        |
| Advanced: Max Polls                                               | `600`               | `POLL_LIMIT_EXCEEDED`. Polls follow `Retry-After` (1–60 s, else 2 s).                                       |
| Advanced: Max Response (MiB)                                      | `100`               | Plus Allowed Hosts and Only the hosts above.                                                                |

Only `notStarted` and `running` keep polling; `failed` ends with `ANALYSIS_FAILED`, other statuses with `ANALYSIS_NOT_COMPLETED`. The `Operation-Location` must be `https` on the endpoint's origin (`INVALID_OPERATION_LOCATION`).

### azure-foundry-llm

Calls a deployed model through the Azure AI Foundry **Responses API** with the `openai` SDK (`client.responses.create()`), which handles retries for connection errors, 408, 409, 429 and 5xx.

- **Endpoint**: the full API base, `https://<resource>.services.ai.azure.com/openai/v1` or `https://<resource>.services.ai.azure.com/api/projects/<project>/openai/v1`.
- **Input**: strings and Responses API input arrays are sent as is; Buffers as UTF-8; other objects (for example Document Intelligence output) as JSON.
- **Output**: generated text (fails if empty when Target is enabled) or the full response in optional **Target**. Optional **Metadata target** receives `{id, requestId, model, status, usage, outputText, maxRetries, timeoutMs}` (plus `response` with **Include Raw Response**).

| Option                                                | Default        | Description                                                                  |
| ----------------------------------------------------- | -------------- | ---------------------------------------------------------------------------- |
| Endpoint, Model                                       |                | API base and deployment name.                                                |
| Instructions                                          |                | Optional system instructions.                                                |
| Source (Input)                                        | `msg: payload` | Also `json`.                                                                 |
| Max Tokens, Temperature                               | empty          | `max_output_tokens`; temperature `0`–`2` (leave empty for reasoning models). |
| Max Retries                                           | `4`            | SDK retries.                                                                 |
| Timeout (ms)                                          | `120000`       | Per attempt, including the body; not an overall deadline.                    |
| Value                                                 | `text`         | Generated text or complete response.                                         |
| Include Raw Response, Enable Logging                  | off            | Logging records model, input size and retry/timeout metadata.                |
| Advanced: Max Response (MiB)                          | `16`           | Not retried when exceeded.                                                   |
| Advanced: Accept only user-role items in input arrays | off            | Other items fail with `INPUT_ROLE_NOT_ALLOWED`.                              |

### azure-ai-search-index

Creates or updates, reads or deletes an Azure AI Search index definition (REST API `2026-04-01`). Create/update needs a `fields` array with exactly one `key: true` field; a missing `name` is filled from **Index**. Delete removes the index and all its documents.

- **Output**: the returned definition (or delete metadata) in **Target**; request metadata in the optional **Metadata target** (suggestion `azureSearchIndex`).

| Option                                  | Default          | Description                                         |
| --------------------------------------- | ---------------- | --------------------------------------------------- |
| Endpoint, Index                         |                  | `https://<service>.search.windows.net`, index name. |
| Operation                               | `createOrUpdate` | Create or Update, Get Definition, Delete Index.     |
| Definition                              | `msg: payload`   | Index schema (also `json`).                         |
| Allow index downtime for schema changes | off              | Only for schema changes that need it.               |
| Timeout (ms)                            | `30000`          | Includes the body.                                  |
| Target                                  | `msg: payload`   | Output property.                                    |
| Advanced: Max Response (MiB)            | `16`             | Plus Allowed Hosts and Only the hosts above.        |

Index names in all three Search nodes must be 1–128 lowercase letters, digits or dashes starting with a letter or digit (`INVALID_INDEX_NAME`).

### azure-ai-search-sync

Pushes documents to an existing index. It does not delete documents missing from the input.

- **Input**: **Documents** as one document, an array, `{value: [...]}`, or a JSON string or Buffer of these.
- **Output**: summary, per-document results or batch responses in **Target**; the summary in the optional **Metadata target** (suggestion `azureSearchSync`).

| Option                                  | Default         | Description                                                                               |
| --------------------------------------- | --------------- | ----------------------------------------------------------------------------------------- |
| Documents                               | `msg: payload`  | `msg`, `flow`, `global`, `json`, `jsonata`, `env`.                                        |
| Action                                  | `mergeOrUpload` | `mergeOrUpload`, `upload`, `merge`, `delete`, or `document` (keep each `@search.action`). |
| Batch Size                              | `500`           | 1–1000 documents per request; batches are also cut before 16 MB.                          |
| Fail node if Azure rejects any document | on              | Per-document failures go to Catch.                                                        |
| Timeout (ms)                            | `30000`         | Per batch, including the body.                                                            |
| Value                                   | `summary`       | `summary`, `results`, `responses`.                                                        |
| Advanced: Max Response (MiB)            | `16`            | Per batch; plus Allowed Hosts and Only the hosts above.                                   |

### azure-ai-search-query

Searches an index. An empty search text without vector queries sends `search: "*"`.

- **Output**: the `value` array (`documents`) or the full response (`response`) in **Target**; metadata (`requestId`, `count`, `coverage`, `answers`, `documentsReturned`, …) in the optional **Metadata target** (suggestion `azureSearch`).

| Option                       | Default                     | Description                                                                                        |
| ---------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------- |
| Search Text                  | `msg: payload`              | Query text.                                                                                        |
| Query Type, Search Mode      | `simple`, `any`             | `simple`/`full`/`semantic`; `any`/`all`.                                                           |
| Search Fields, Select        | empty                       | Comma-separated field names.                                                                       |
| Filter                       | empty                       | OData filter. A dynamic source must resolve to a non-empty string.                                 |
| Top, Skip                    | `10`, empty                 | Integers, Top ≥ 1, Skip ≥ 0.                                                                       |
| Total Count                  | `false`                     | Include the total count.                                                                           |
| Semantic Config              | empty                       | Semantic configuration name.                                                                       |
| Parameters                   | `json: {}`                  | Extra request body properties (`vectorQueries`, `facets`, `orderby`, …), applied after the fields. |
| Timeout (ms), Logging        | `30000`, `false`            | Timeout ≥ 1000.                                                                                    |
| Value, Target                | `documents`, `msg: payload` | Output selection.                                                                                  |
| Advanced: Max Response (MiB) | `100`                       | Plus Allowed Hosts and Only the hosts above.                                                       |

Static `json` or `env` **Parameters** override the fields. Parameters from `msg`, `flow`, `global` or JSONata cannot widen the query: their `filter` is combined as `(<Filter>) and (<Parameters filter>)` and must be one closed group (`FILTER_INVALID`), their `top` can only lower **Top**, and with a configured Filter a vector query may not carry `filterOverride` (`PARAMETERS_CONFLICT`).

## Security

By design, some settings let message data choose what a node touches. Restrict them where `msg` is untrusted:

- **Storage paths and shares**: with dynamic mode, or a share or path typed from `msg` or JSONata, the message chooses which file is read, overwritten, moved or recursively deleted, anywhere in the share (and in any share the credential reaches if the share name is msg-typed). Set **Base directory**, type the share name as `str`/`env`, and use a SAS scoped to one share with minimal permissions.
- **Endpoints**: a runtime endpoint receives the API key or token. The Azure default hosts only keep credentials away from non-Azure hosts, since anyone can create an Azure service; list your own hosts and enable **Only the hosts above** for untrusted data.
- **Mailboxes**: Graph application permissions reach every mailbox of the tenant, so a msg-typed Mailbox can read, move or send mail as anyone (for example the CEO). Fill in **Allowed** on the Email Config and scope the app registration with Exchange Online [RBAC for Applications](https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac).
- **Model input**: an input array from msg is sent verbatim, including `system`/`developer` items and file or image URLs the service fetches. Enable **Accept only user-role items in input arrays** or pass untrusted text as a string.
- **Document URLs**: with Input Format `auto`, a string starting with `http` makes Azure fetch that URL; use `base64` or `buffer` for untrusted text. Email bodies are sent as HTML.
- **Transport**: Document Intelligence endpoints, the File Service URL and connection strings must use `https`; redirects are refused on all credentialed requests.
- **Credentials**: keep secrets in config-node credentials, never in the File Service URL, flows, inject nodes or logs. SDK errors may carry diagnostic details; redact before forwarding. With Entra ID, the Azure Files role bypasses file ACLs (backup intent), so scope it to one share, and pin **Credential** when the host has several identities.

### Upgrade notes

Behavior changes from the 2026-11 security round:

- Search, Document Intelligence and Foundry: a runtime endpoint off the Azure hosts fails with `ENDPOINT_NOT_ALLOWED`; add it under **Allowed Hosts** or type it `str`/`env`.
- Document Intelligence: an `http://` endpoint fails with `INVALID_ENDPOINT`.
- Document Intelligence: polling ends on any status other than `notStarted`/`running`/`succeeded`, after 10 min or 600 polls, with 120 s per request; raise or zero the limits for long analyses.
- Document Intelligence: an `Operation-Location` off the endpoint's https origin fails with `INVALID_OPERATION_LOCATION`.
- All credentialed HTTP requests fail on a 3xx with `REDIRECT_NOT_ALLOWED`; configure the final URL.
- Response bodies above **Max Response (MiB)** fail with `RESPONSE_TOO_LARGE` (16 MiB for index, sync, Foundry, email-write, email-transfer; 100 MiB for query, Document Intelligence, email-read).
- Search and Foundry timeouts cover the body; the email nodes have a new **Timeout (ms)** of 120 s (`REQUEST_TIMEOUT`).
- email-read: Email Count and `msg.email.limit` must be an integer 1–1000 (`INVALID_LIMIT`).
- Search index names must match Azure's rules (`INVALID_INDEX_NAME`).
- Graph IDs `.` and `..` fail (`INVALID_FOLDER_ID`, `INVALID_MESSAGE_ID`, `INVALID_USER_ID`).
- Search Query: runtime Parameters can no longer widen Filter or raise Top (`FILTER_INVALID`, `PARAMETERS_CONFLICT`); leave Filter/Top empty where msg must decide them.
- Folder discovery stays on `https://graph.microsoft.com` (`INVALID_NEXT_LINK`) and stops at its limits (`FOLDER_LIMIT_EXCEEDED`); editor notifications show plain text.
- file-read and directory-watch: `stats` is an allowlisted copy without the SDK response object, `copySource`, `requestId`, `version` and `date`.
- file-read: files above **Max size** (now 16 MiB by default, previously 100 MiB) fail with `FILE_TOO_LARGE` before the download.
- Storage paths with characters Azure Files forbids fail with `INVALID_PATH`; invalid share names with `INVALID_SHARE_NAME`.
- file-config: `http` connection strings and File Service URLs with a query or user info fail with `INVALID_SERVICE_URL`; move a SAS into the **SAS Token** credential.
- Storage requests time out after 300 s (`TIMEOUT`).
- directory-watch fails polls above 10000 entries, directory-action List above 100000 (`TOO_MANY_ITEMS`); recursive delete and directory copy stop below 64 levels (`TOO_DEEP`).
- directory-watch close aborts its in-flight requests.
- New opt-ins, no change until set: **Allowed** mailboxes, **Only the hosts above**, **Accept only user-role items in input arrays**, **Base directory**, and the Entra **Credential** type.

## Examples

Import via **Menu → Import → Examples → @faigle/node-red-contrib-azure-apps**; see [examples/README.md](examples/README.md) for prerequisites and cleanup. Configure placeholders first; some flows send mail or incur charges.

- `file-read`: static read, dynamic actions, custom target, message source.
- `file-write`: static write, append, dynamic actions, message target.
- `file-transfer`: static copy, move with setup, dynamic actions, message paths.
- `directory-action`: static list, create and delete, dynamic actions, message source.
- `directory-transfer`: static copy, static move, dynamic actions, message paths.
- `directory-watch`: watch share files.
- `email-read`: static inbox, dynamic options, custom target, message user.
- `email-write`: static send, message fields, dynamic email, attachment.
- `email-transfer`: move message, read newest then archive, dynamic transfer, message user.
- `document-intelligence`: static URL analysis, message document URL, dynamic analysis, Base64 and custom target.
- `foundry-llm`: static prompt, message input and custom output, message configuration, API key and full response.
- `ai-search`: create index, sync documents, simple query, filtered query with count, message-driven query, delete document, end-to-end.

## License

MIT
