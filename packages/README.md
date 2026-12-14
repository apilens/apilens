# Packages

Client SDKs, versioned and released independently of the platform
(release-please components `sdk-python`, `sdk-ts`, `sdk-browser`, `sdk-java`).

- `packages/sdk-python`: Python SDK with framework middleware (PyPI: `apilenss`)
- `packages/sdk-typescript`: JavaScript/TypeScript SDK for Express (npm: `apilens-js-sdk`)
- `packages/sdk-browser`: Browser SDK for real user monitoring (npm: `apilens-browser-sdk`)
- `packages/sdk-java`: Java SDK with Spring Boot auto-configuration (Maven: `ai.apilens:apilens-java-sdk`)
- `packages/action-release`: GitHub Action that records a release and its commits (`POST /v1/releases`, ADR 0026)

The three server SDKs speak the v1 ingest JSON format (`/v1/requests`,
`/v1/logs`, `/v1/traces`, `/v1/deploys`), which the v2 edge keeps unchanged.
The browser SDK posts to `/v1/rum` with a public browser key (ADR 0019).
