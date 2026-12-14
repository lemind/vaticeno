# Dependency and Kubernetes access audit — 2026-12-14 (T1256o)

Read only, nothing changed: a version change and the chart's settings need the owner's go-ahead (AGENTS.md).
Tools: `npm audit --omit=dev` on this branch and on `main`, the OSV database for each new package at its locked
version, the lockfile, both Dockerfiles, and every template in both charts.

## The new runtime packages

| Package | Locked | Known advisories | Notes |
|---|---|---|---|
| `@confluentinc/kafka-javascript` (Node) | 1.6.0, exact | none of its own | Its install script fetches a prebuilt librdkafka through `@mapbox/node-pre-gyp` 1.0.11, which unpacks it with `tar` 6.2.1: **critical** (path traversal and file overwrite on extraction). Install time only, during the image build; nothing unpacks an archive at run time. 1.11.1 (no major change) moves to `tar` ^7.5.16; advisories below `tar` 8.0.0 remain |
| `amqplib` (Node) | 0.10.9, exact | none | |
| `redis` (Node) | 6.4.0, exact | none | |
| `prom-client` (Node) | 15.1.3, `^` range | none | Locked by the lockfile |
| `confluent-kafka` (Python) | 2.16.2 | none | Range `>=2.6,<3` |
| `websockets` (Python) | 17.2 | none | Range `>=13`, no upper bound |
| `prometheus-client` (Python) | 0.26.0 | none | Range `>=0.21,<1` |

**Already on `main`, not from this feature**: `zod` 4.6.5 (high, memory exhaustion on oversized constrained
collections, fixed in 4.6.6), `ws` 8.22.0 through `@google/genai` (high, unbounded pong replies, fixed in 8.23.0),
`fastify` (low), and `fast-uri`, `glob`, `minimatch` (moderate). `npm audit fix` without `--force` fixes them.

**Builds**: the Node image runs `npm ci` with development packages included. The Python image installs from
`pyproject.toml` ranges with no lockfile or hashes, so two builds of one commit can differ.

## Kubernetes access (both charts)

The chart creates no Role, ClusterRole, RoleBinding or ServiceAccount, and no code calls the Kubernetes API.
The settlement worker's oracle key is right: a Secret mounted read-only (0400) into an init container only, copied
to a memory-backed volume at 0600 for the worker's user. The status, statistics and settlement pods read only the
secret keys they name. The gaps:

| # | Gap | Effect |
|---|---|---|
| K1 | Every Node pod, the public web pod included, loads the whole `vaticeno-secrets` (`envFrom`): X credentials, the X token key, and the settlement and statistics database addresses | A web pod compromise yields the X account and the settlement database role. The droplet keeps the settlement address in its own file, so the chart is looser than production |
| K2 | No pod sets `automountServiceAccountToken: false` | Every pod carries the namespace's default service account token, which nothing uses |
| K3 | No container security context besides the image's user: no `runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, dropped capabilities or seccomp profile. The key copy runs as root (`fsGroup` would do) | |
| K4 | No NetworkPolicy. Redis has no password; Kafka listens in plaintext without authentication; RabbitMQ's management port is a cluster service | Any pod reaches every store and broker, the settlement worker's pod included |
| K5 | No resource limits (only the web pod requests CPU, for the autoscaler); the ingress has no TLS section; infrastructure images use moving tags (`postgres:17`, `redis:7.4-alpine`), the app's images a commit tag, never a digest | |

`values-prod.yaml` in both charts says it is "never applied": production stays on the droplet. These gaps are
the chart's, not production's.
