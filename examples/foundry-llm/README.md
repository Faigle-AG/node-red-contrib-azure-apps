# Azure Foundry LLM examples

Import one flow and configure its endpoint, model deployment and authentication before pressing Inject. Examples 01–03 use Entra authentication; example 04 uses an API key stored in the configuration node. Use a dedicated test identity and synthetic prompts. No mandatory example environment variables or embedded secrets are used.

| Flow                               | Demonstrates                                                    |
| ---------------------------------- | --------------------------------------------------------------- |
| 01 Static prompt                   | Literal input and fixed instructions                            |
| 02 Message input and custom output | A question from the message and a separate answer property      |
| 03 Message configuration           | Endpoint, model and instructions supplied by message properties |
| 04 API key and full response       | API-key authentication and complete response output             |

Each manual click invokes the model; retries and service usage can incur charges. Responses API inputs are not automatically interchangeable with Chat Completions histories. Model output is untrusted and nondeterministic. Full-message Debug output may include prompts, responses and metadata; do not expose sensitive material.

These flows provision no resources or delete retained provider data. Manage retention and cleanup in the service. Tests mock the SDK/identity boundary and verify request/output contracts, not actual deployment access, inference quality or billing behavior.

In 03 the endpoint comes from the message and receives the credential. An endpoint from msg, flow, global or JSONata is accepted only on Azure OpenAI/Foundry hosts (`*.openai.azure.com`, `*.openai.azure.us`, `*.services.ai.azure.com`, `*.cognitiveservices.azure.com`, `*.cognitiveservices.azure.us`, `*.cognitiveservices.azure.cn`) or on hosts listed under **Allowed Hosts** on the node. When the input is an array from untrusted data, enable **Accept only user-role items in input arrays**.
