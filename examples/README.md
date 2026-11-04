# Azure examples

Import one JSON flow via **Menu → Import → Examples → @faigle/node-red-contrib-azure-apps**. Flows are enabled, use manual Injects and contain setup/cleanup comments. Configure every placeholder connection, endpoint, share, mailbox and deployment before triggering operations. Never put credentials in Inject nodes.

| Folder                                     | Prerequisite / effects                                                                                                                  |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `file-read`, `file-write`, `file-transfer` | A disposable Azure Files share and authorized connection; setup writes sample files, then read/write/append/copy/move/delete operations |
| `directory-action`, `directory-transfer`   | A disposable share; setup creates sample directories before list/copy/move/delete operations                                            |
| `directory-watch`                          | An existing share and watched directory **before deployment**; polling starts on deploy, while manual buttons create subsequent events  |
| `email-read`                               | Authorized test mailbox; reads selected folders, with static or message-based mailbox selection                                         |
| `email-write`                              | Authorized test sender and a recipient you control; sends real mail when triggered                                                      |
| `email-transfer`                           | Disposable test messages; moves mail to another folder; the newest-message example handles an empty inbox                               |
| `document-intelligence`                    | Authorized Document Intelligence resource; URL/base64 analysis can incur charges                                                        |
| `foundry-llm`                              | Authorized endpoint and model deployment; each invocation can incur charges                                                             |
| `ai-search`                                | Disposable Search index; definitions and documents are synthetic; indexing is asynchronous                                              |

Filesystem examples do not provision the share itself. The node comments name the example directories: delete only those directories afterward, never a shared production root. Disable watchers before cleanup. Email send/move operations cannot be rolled back by these flows. Clean test mail through the mailbox and manage provider-retained data through the service.

There are 48 flows covering every worker node. Tests execute their actual wiring with mocked Azure SDK/HTTP boundaries and a fake file share. They verify local request, output and sequencing contracts, not real Azure permissions, document acceptance, indexing latency or model quality.
