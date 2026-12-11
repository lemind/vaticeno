# Quickstart: the local cluster and a load run

Everything here runs on the owner's machine. Nothing touches production, its database or X.

## Prerequisites

Docker, `k3d`, `kubectl`, `helm`, `k6`, and the repository's Python venv with the `load` extra (Locust). About 4.3 GB
of memory for the cluster with brokers, cache and dashboards (the k3d node, measured 2026-12-11; 3.0 GB of it in pods).

## 1. Bring the cluster up

```sh
deploy/k3d/up.sh            # creates cluster "vaticeno", builds and imports both images, installs keda and
                            # kube-prometheus-stack, then the infrastructure chart, then the application chart
kubectl -n vaticeno get pods  # all Running/Completed: web, bot, status, settle-base-local, publisher,
                              # invalidator, repost-consumer, statistics, kafka, rabbitmq, redis, postgres,
                              # pgbouncer, anvil, stub; and the monitoring and keda namespaces
```

`up.sh` runs the migration hook, deploys the escrow to anvil, and seeds 200 claims. Pages are at
`http://localhost:8080`, the status page at `http://status.localhost:8080`, Grafana at
`http://grafana.localhost:8080`. When 8080 is taken, `K3D_PORT=8088 deploy/k3d/up.sh` serves them on 8088.

## 2. Watch one claim's events go through

```sh
kubectl -n vaticeno exec deploy/bot -- npm run seeds:judge -- --count 1
```

Expect: one `claim.judged` row in `events`, two rows in `event_deliveries`, the statistics view's counts up by one,
the claim page's `x-cache` header back to `miss`, the status page updated without a reload.

## 3. Kill things

```sh
kubectl -n vaticeno scale statefulset kafka --replicas 0   # the task queue keeps receiving events
kubectl -n vaticeno scale statefulset kafka --replicas 1   # the log catches up, in order
```

## 4. Load runs

The web pods run with `RATE_LIMIT_PER_MINUTE=1000000` and `TRUSTED_PROXIES` set to the ingress's addresses, so
each locust user's forwarded address counts as a visitor and none is answered 429.

```sh
.venv/bin/locust -f load/locustfile.py --headless -H http://localhost:8080 -u 400 -r 20 -t 5m --only-summary
k6 run -e TARGET=http://stub.localhost:8080 load/k6/burst.js      # mention bursts through the bot (BURSTS, SIZE, RATE)
kubectl -n vaticeno exec deploy/bot -- npm run load:events -- --count 10000   # an event burst: Kafka, and RabbitMQ marking each not a task
kubectl -n vaticeno exec deploy/bot -- npm run seeds:judge -- --count 1000   # verdicts: RabbitMQ repost tasks
```

Read req/s, p95, page replicas, consumer lag and scale-up times off the "Vaticeno load" dashboard; record one row
per run in `specs/003-python-platform/capacity.md` with the machine, the date and the replica count.

## 5. Rebuild a view

```sh
helm -n vaticeno upgrade vaticeno deploy/helm/vaticeno --reuse-values --set statistics.rebuild=2
kubectl -n vaticeno logs -f job/stats-rebuild-v2
helm -n vaticeno upgrade vaticeno deploy/helm/vaticeno --reuse-values --set statistics.rebuild=0   # removes the Job
```

Expect "caught up", then `stats_v2_*` equal to `stats_v1_*` row for row. The rebuild is a Job, never an exec into a
reader: KEDA removes readers as their lag falls, and the one running the rebuild with them. A rerun resumes; a
Job never reruns or changes, so set 0, then the version again (also before a deploy with a new image). The chart
refuses to rebuild the version the readers run. The
version 2 tables come from a version 2 migration; until one exists, create them by hand as copies of version 1's
shape (`create table stats_v2_author (like stats_v1_author including all)`, the same for `daily`) and drop them
after, as the rebuild test (T1249) does.

## 6. Down

```sh
deploy/k3d/down.sh
```
