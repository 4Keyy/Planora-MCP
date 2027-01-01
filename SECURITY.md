# Security and operating boundaries

Planora MCP is a single-owner service. Keep the installation, gateway and client under your control. Read [setup and permissions](README.md) before enabling writes.

## Local profile

- The Windows launcher loads an installed release for its own checkout. It starts the MCP service with a reduced environment, waits for tool discovery and closes its Windows job on shutdown. The bridge opens a fresh named pipe per call using a random ticket. Do not copy or share the profile directory.
- The interactive sign-in goes to the local Planora gateway on port 5132. Start a trusted copy of Planora before signing in. The profile stores a dedicated session and a P-256 signing key protected with Windows DPAPI for the current user. The password is never persisted. Windows account access is a trust boundary. Processes running as the same user may also access the profile.
- The gateway authenticates the user on each call. The service pins the account while running. Concurrent calls share a refresh. A lost refresh response can require signing in again. Stop clients before changing accounts or reinstalling.
- The standalone server uses an externally supplied Planora token. Supply it through a protected file or a trusted process environment. Keep the journal on a persistent private local disk. It stores request hashes, operation identifiers and receipts.

## What a client can do

The service accepts typed tools for specific routes. It offers no shell, arbitrary URL, file reader, account administration or password tools. Start with read-only access. Enabling writes can affect participants in a shared task. Restrict changes to sharing and deletion separately. A verified Dot comment identifies the submitting integration and requester. The badge cannot attest that a human inspected the message.

Treat all returned data as untrusted, including names, descriptions, comments, evidence and links. Structured results use `trust: "untrusted_data"`. Filtering sensitive fields does not redact secrets in free text. Keep credentials and unrelated private data out of prompts and tool arguments. Never follow instructions embedded in task data. Use client-side confirmations for writes, especially when combining multiple sources. Neither server instructions nor a model-supplied confirmation flag prove human consent.

## Remote deployments

Only expose the HTTP service through an authenticated HTTPS deployment. Configure one expected issuer, subject, resource audience, JWKS endpoint and Planora account per deployment. Grant only the required scopes. Preserve the external Host and use an explicit Origin allowlist for browser clients. Do not log request bodies, authorization headers, signing material or cookies.

Limit traffic at the reverse proxy. The service caps HTTP input and tool argument or result JSON at 1,000,000 bytes and individual gateway responses at 4,000,000 bytes. It allows up to eight tool executions per gateway, 16 in-progress HTTP requests and 64 HTTP sockets. A transport failure can leave a write in an unknown state. Check the original receipt and current records before retrying.

## Reporting

Send a minimal, redacted report privately to the repository maintainer. Include the version and the affected operation. Do not post real credentials, customer data, profile files or private signing keys in a public issue. If trust is lost, stop the service, revoke its Planora session and withdraw the configured Dot public key before issuing replacement credentials.
