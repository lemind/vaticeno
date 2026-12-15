# The vaticeno chart

Every Vaticeno process from the two images (`deploy/docker/`), on the `vaticeno-infra` release. Installed by
`deploy/k3d/up.sh`; production stays on the droplet (`deploy/deploy.sh`), so `values-prod.yaml` is a shape, never
applied.

## Migrations are expand-only

The `migrate` hook Job runs `db:migrate` and then `events:backfill` before any new pod starts (spec 012 research R10).
Old pods keep running against the new schema until they are replaced, so a migration only adds: a new table, a
nullable or defaulted column, a new index, a wider constraint. Dropping or renaming a column, or narrowing a type,
takes two releases: the first stops every use of it, the second removes it.

## Secrets

`up.sh` creates `vaticeno-secrets` (database addresses, the RabbitMQ address, stub X and model credentials,
`X_TOKEN_KEY`, the status page's sign-in) and one `vaticeno-oracle-<market>` per market from the uncommitted
`deploy/k3d/local.env`. No secret is in a values file or an image. Each process reads only the keys it names
(`templates/_helpers.tpl`): the web pods hold no X key and no settlement address (`specs/012-capacity-and-scaling/audit.md`).
