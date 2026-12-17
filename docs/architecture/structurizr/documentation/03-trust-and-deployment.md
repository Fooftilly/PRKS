# Trust boundaries and deployment

## Browser to server

The browser is not an authorization authority. The HTTP layer admits requests and establishes a request context. Domain commands and queries verify the needed capabilities and the Library epoch. PostgreSQL row-level security backs Library isolation. A request, job or offline replay must pass its own authorization and scope checks.

[Session and password rules](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/login-security.md) | [Threat model](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/threat-model.md) | [Canonical security controls](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/secure-coding.md).

## Document and outbound processing

The document-processing child receives named inputs, bounded scratch output and resource limits; it is not an additional network-facing service. Unsupported confinement refuses the affected processing instead of silently running it without the boundary. The parent owns canonical writes.

The metadata lookup returns candidate fields from fixed public DOI/ISBN services after an explicit request. It does not store them. Other external services have their own defined boundaries. The context diagram describes these destinations, not permission for new network access.

[Configuration reference](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/configuration-reference.md) | [Trust boundaries and residual risks](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/threat-model.md).

## Process topology

Docker Compose runs the database, one-shot migration, web and worker roles. They share the configured database and bound storage root. With the optional forwarding file, Docker's syslog driver sends the output of `migrate`, `web` and `worker` over TLS to the operator's log collector, and an `admin-events` service without network reads the security log read-only so that admin command events reach the collector too. The network connection belongs to Docker, not to a PRKS process. Source deployments may run an embedded worker as documented. The browser uses HTTP/HTTPS to the web endpoint. The database and managed files are not separate public APIs. The visualization tooling is not part of this deployment.

[Compose definition](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docker-compose.yml) | [Log forwarding](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/security-events.md) | [Configuration and process roles](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/configuration-reference.md) | [Build and release artifacts](https://github.com/Fooftilly/PRKS/blob/@REVISION@/docs/releases.md).
