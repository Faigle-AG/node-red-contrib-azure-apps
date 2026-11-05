# Azure Document Intelligence examples

Import one flow and configure a Document Intelligence resource endpoint and authorized connection. Use the base resource URL, not an analyze route. Entra credentials require resource access; an API-key connection must contain that resource's key. Submission and polling use the same authentication.

All examples select `prebuilt-layout` for the v4 API. Deploy and press the manual Inject. Azure must be able to retrieve URL inputs; replace the sample URL if necessary and send only documents you are authorized to upload. Requests can incur charges.

| Flow                        | Demonstrates                                                   |
| --------------------------- | -------------------------------------------------------------- |
| 01 Static URL analysis      | A literal document URL                                         |
| 02 Message document URL     | A URL supplied in a message property                           |
| 03 Dynamic analysis         | `msg.document` options including model, data, format and pages |
| 04 Base64 and custom target | An embedded synthetic PDF and a custom result property         |

The endpoint and authentication remain configured on the node/config node in dynamic mode. Results appear in Debug after polling completes. These flows provision no Azure resources and do not delete service-retained analysis data; manage retention through the service.

Tests treat documents as opaque data and mock HTTP/authentication. They verify requests and routing, not actual PDF acceptance or extraction quality.

The node requires an `https` endpoint and polls only the `Operation-Location` on that endpoint's origin. Polling stops after the analysis timeout (default 10 minutes) or the poll limit (default 600), and on any status other than `notStarted` or `running`. With **Auto-Detect**, a string starting with `http` is sent as a URL that Azure fetches; use **Base64 String** or **Buffer** for untrusted text.
