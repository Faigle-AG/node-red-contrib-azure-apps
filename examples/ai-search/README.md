# Azure AI Search examples

Use a disposable Search service/index and synthetic data. Import the desired flow, set every endpoint to your service and enter the appropriate API key in its configuration node. The default index name is `node-red-example-customers`; change it consistently if necessary. No environment variables are required.

Deploy and use the manual Injects. Creation/indexing/deletion requires write permission; queries require read permission. Configure all steps before running: completed operations are not rolled back if a later step fails.

| Flow                            | Action                                                                                          |
| ------------------------------- | ----------------------------------------------------------------------------------------------- |
| 01 Create customers index       | Creates/updates the embedded schema                                                             |
| 02 Sync sample documents        | Uploads three synthetic customer records; run 01 first                                          |
| 03 Simple text query            | Queries searchable fields; run 01 and 02 and allow indexing to finish                           |
| 04 Filtered query and count     | Requests a filtered full response with counts                                                   |
| 05 Message-driven query         | Reads endpoint, index, text and options from Inject message properties                          |
| 06 Delete document              | Deletes synthetic customer `K0003` on explicit click                                            |
| 07 End-to-end create sync query | Creates and uploads on one branch; use the separate query Inject after indexing becomes visible |

The schema explicitly marks queried text/identifier fields searchable. Search indexing is asynchronous: an upload acknowledgement is not a guarantee that an immediate query sees the documents. Retry the manual query after a short wait rather than assuming deterministic latency.

Delete only the disposable index when finished. Tests mock HTTP and assert schema/request/wiring contracts; real service acceptance, permissions and indexing latency require a live-service check.

In 05 the endpoint comes from the message. The node sends its API key to that endpoint, so an endpoint from msg, flow, global or JSONata is accepted only on Azure AI Search hosts (`*.search.windows.net`, `*.search.azure.us`, `*.search.azure.cn`) or on hosts listed under **Allowed Hosts** on the node. Options from msg cannot widen the query: the msg `filter` is combined with the node Filter as `(<node>) and (<msg>)` and must be one closed group, and the msg `top` cannot exceed the node Top. Other msg options, such as `select` or `queryType`, override the node fields.
