# SCOPE threat model

SCOPE mediates access to cloud resources that can incur charges. Protect provider credentials, workspace membership, session access information, job inputs and outputs, billing records, and the ability to launch and stop machines.

| Boundary | Controls | Remaining exposure |
| --- | --- | --- |
| Browser and API | Browser session cookies are HttpOnly. Mutations check the configured origin. Workspace and role checks guard resources. API keys have scopes. | Operators must configure HTTPS, the public origin, and trusted proxy settings. |
| Provider credentials | Direct credentials use authenticated encryption. AWS uses a delegated role with an external ID. Paired runners use credentials in their own environment. | Provider encryption keys lack versioned rotation and production startup enforcement. A lost key can prevent access to saved provider credentials. |
| Runner enrollment and runtime | Pairing credentials are hashed and scoped to a connection. Runners report resource state to the API. | The initial pairing credential also serves as the runtime credential. A disconnected runner can still authenticate for residual tasks. |
| Paid launches | Direct EC2 and RunPod sessions reserve estimated compute cost, record a deadline, and reconcile stop attempts. AWS can use a provider-side deadline where the installed stack supports it. | Hosted MCP has write tools without a server-enforced human approval. Real-provider termination and billing remain unverified. RunPod cleanup depends on a running SCOPE API. |
| Workload execution | Provider runners use approved image digests. Browser sessions use short-lived access credentials where supported. | Local Docker access and customer-managed GPU runners are trusted infrastructure. Operators must isolate workloads from unauthorized host, network, and credential access. |

## Release follow-up

Resolve the hosted MCP approval gap, runner credential expiration and revocation, and provider key rotation before relying on this release for unfamiliar users with access to paid cloud resources. Verify the direct launch and stop paths in controlled provider accounts. The earlier audit describes the findings in detail. [Audit](audit.md) · [Live verification plan](live-test.md)

Three CodeQL alerts remain open. Two flag outbound provider requests. The release review identified hostname, origin, and input validation on the catalog paths. The third flags HMAC-SHA1 in TURN credential generation, where coturn REST authentication expects that format. Confirm the controls and compatibility in follow-up before closing the alerts. [Release review](https://github.com/Ordryth/scope/pull/15)

Report suspected vulnerabilities privately and redact credentials, customer input, and output. [Security policy](../SECURITY.md)
