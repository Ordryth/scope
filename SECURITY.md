# Reporting a security issue

Use [GitHub’s private vulnerability report form for SCOPE](https://github.com/Ordryth/scope/security/advisories/new). It sends the report to repository maintainers. Keep the details in that private thread while maintainers investigate.

Include the affected component, commit or CLI version, the expected behavior, what you observed, and the potential impact. For a hosted issue, the affected page or API route and approximate UTC time help locate the event. Redact API keys, cloud credentials, cookies, pairing files, and customer inputs or outputs.

Maintainers use the private thread to acknowledge the report, ask follow-up questions, and coordinate a fix and disclosure. Fixes target the current `main` branch. Hosted fixes are rolled out separately. Check [published security advisories](https://github.com/Ordryth/scope/security/advisories) for affected versions and updates.

Read about deployment controls and remaining security gaps in the [threat model](docs/threat-model.md) and [self-hosting guide](docs/self-hosting.md).

For a functional bug with no security impact, use the [public bug form](https://github.com/Ordryth/scope/issues/new?template=bug.yml).
