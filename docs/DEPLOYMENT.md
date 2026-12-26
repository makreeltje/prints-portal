# Deployment

The portal is one container. It needs a folder with your prints (read-only),
a volume for its own data, and a reverse proxy in front of it for HTTPS.

## Docker Compose

```bash
cp .env.example .env     # fill in PRINTS_ROOT, SESSION_SECRET, ADMIN_*
docker compose up -d
```

`docker-compose.yml` mounts `PRINTS_ROOT` at `/prints` **read-only** and keeps
everything the app writes in the named volume `data`. Every setting in
[CONFIGURATION.md](CONFIGURATION.md) is passed through from `.env`; an empty
value counts as unset.

The image is published to `ghcr.io/makreeltje/prints-portal` on every green
push to `main`, tagged with the version, the commit and `latest`.

## Behind a reverse proxy

Three things matter: forward the `X-Forwarded-*` headers, allow the WebSocket
upgrade on `/api/live`, and set `TRUSTED_PROXIES` so the app believes those
headers. Without the upgrade the app still works, but the dashboard stops
updating by itself and the Live dot shows as reconnecting.

Set in `.env`:

```
PUBLIC_URL=https://prints.example.com
TRUSTED_PROXIES=uniquelocal
```

`uniquelocal` covers the private ranges Docker uses; a specific network such
as `172.18.0.0/16` is tighter.

### Caddy

Caddy upgrades WebSockets and sets the forwarded headers by itself:

```caddy
prints.example.com {
    reverse_proxy prints-portal:8080
}
```

### Traefik

With labels on the service in `docker-compose.yml`:

```yaml
labels:
  - traefik.enable=true
  - traefik.http.routers.prints.rule=Host(`prints.example.com`)
  - traefik.http.routers.prints.entrypoints=websecure
  - traefik.http.routers.prints.tls.certresolver=le
  - traefik.http.services.prints.loadbalancer.server.port=8080
```

Traefik handles the upgrade and the forwarded headers on its own.

### Nginx

Nginx needs the upgrade spelled out:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl http2;
    server_name prints.example.com;

    # TLS certificate directives here.

    client_max_body_size 4m;   # the logo upload is capped at 1 MB

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 1h;   # keeps the live connection open
    }
}
```

## Kubernetes

The image runs as it is. What the deployment has to set:

- **One replica, strategy `Recreate`.** SQLite, the index queue, the live
  updates and the rate limits all belong to one process.
- **Volumes:** a persistent volume on `/data`, and the prints folder read-only
  on `/prints`. With `hostPath`, use type `Directory`, so the pod does not start
  when the folder is missing.
- **File events** work on a local disk. On a network share, set
  `WATCH_POLLING=true`.
- **Security:** nothing outside `/data` is written, so the root filesystem can
  be read-only. CI starts the image this way, without capabilities.
- **`TRUSTED_PROXIES`:** every proxy between the visitor and the pod, not only
  the last one. If one is missing, all visitors look like one address and share
  the rate limits for signing in and for Deel-links.
- **`PUBLIC_URL`:** the public address. The OIDC redirect is built from it and
  must be registered with the provider.
- **Secrets:** `SESSION_SECRET` and `OIDC_CLIENT_SECRET`. A new
  `SESSION_SECRET` signs everyone out.
- **`SPOOLMAN_URL`:** the Service name, when Spoolman runs in the cluster too.
- **Memory:** measure with your own prints folder before you choose a limit.

The parts of the pod that are specific to this app:

```yaml
spec:
  automountServiceAccountToken: false
  securityContext:
    runAsUser: 1000
    runAsGroup: 1000
    runAsNonRoot: true
    fsGroup: 1000
  containers:
    - name: prints-portal
      image: ghcr.io/makreeltje/prints-portal:latest # better: a fixed version tag
      ports:
        - containerPort: 8080
      securityContext:
        readOnlyRootFilesystem: true
        allowPrivilegeEscalation: false
        capabilities:
          drop: [ALL]
      livenessProbe:
        httpGet: { path: /livez, port: 8080 }
      readinessProbe:
        httpGet: { path: /readyz, port: 8080 }
        timeoutSeconds: 5 # the app itself waits up to 3 seconds for the database
```

Back up the database before an update (see [Backups](#backups)):

```bash
kubectl exec deploy/prints-portal -- node backend/dist/cli/backup.js > prints-portal-backup.db
```

## PostgreSQL or MariaDB

SQLite on the data volume is the default and is enough for one workshop. For
an existing database server, set `DATABASE_URL` and give the app its own
database and user:

```yaml
DATABASE_URL: postgres://prints_portal:<password>@db:5432/prints_portal
# or
DATABASE_URL: mysql://prints_portal:<password>@db:3306/prints_portal
```

Migrations run at start-up on all three, and the app refuses to start if one
fails. There is no built-in migration **between** database engines: starting
on another engine means indexing the prints folder again and re-entering the
settings, so choose before you put real invoices in.

MariaDB needs `utf8mb4`; the tables are created with `utf8mb4_bin`.

## Backups

Back up **`DATA_DIR`** (the `data` volume). It holds:

- the database, when you use SQLite;
- `invoices/` — the stored PDF and a JSON snapshot of every final invoice and
  credit note, which is the part you cannot recreate;
- `branding/logo.png`;
- `thumbnails/` — a cache, recreated on demand.

The prints folder is yours and is never written to, so back it up as you
already do. With PostgreSQL or MariaDB, back the database up separately.

A simple copy while the app runs is fine for the files, but not for SQLite:
that can catch the database mid-write. This command writes a consistent copy
to stdout while the app runs:

```bash
docker compose exec -T prints-portal node backend/dist/cli/backup.js > prints-portal-backup.db
```

It exits with a code other than 0 when something is wrong, so check that before
you keep the file; messages go to stderr. The copy is held in memory, which is
fine for a database of a few MB. It works for SQLite only and holds the
database only: `invoices/` and `branding/` still have to be copied as files.

To restore, stop the container, put the files back in the volume and the copy
at `/data/prints-portal.db`, owned by uid 1000. **Delete
`prints-portal.db-wal` and `prints-portal.db-shm`** if they are there: they
belong to the old database. Then start the container. The index rebuilds itself
from the prints folder if anything is missing.

## Upgrading

```bash
docker compose pull
docker compose up -d
```

Migrations run automatically at start-up. Back up the data volume first; there
is no automatic downgrade, so going back a version means restoring the backup.

Watch the first start after an upgrade:

```bash
docker compose logs -f prints-portal
```

`database migrated` lists the migrations that ran; `prints portal started`
means it is up. The app exits with every problem listed if a setting is wrong.

## Health

None of these needs a sign-in:

| Address        | Answers `200` when                                        | Use it for                                               |
| -------------- | --------------------------------------------------------- | -------------------------------------------------------- |
| `GET /healthz` | the database answers                                      | the container healthcheck (built into the image), uptime |
| `GET /livez`   | the process answers; the database is not looked at        | a liveness probe: a restart does not repair a database   |
| `GET /readyz`  | the database answers and every migration has been applied | a readiness probe                                        |

Otherwise `/healthz` and `/readyz` answer `503`. `/healthz` also returns the
state of the prints folder. A problem there gives `200` with the status
`degraded`, because the portal still works without it.

### An empty prints folder

A prints folder without a single klant folder, while the portal has indexed
prints, is what a failed mount looks like. The portal then archives nothing,
logs a warning and reports the folder as `down` in `/healthz`. Everything
continues by itself after the next scan or restart with the folder back.

This also means that removing the **last** klant folder archives nothing. If you
really emptied the folder, put one (empty) klant folder in it and choose
**Opnieuw indexeren**.

## If file changes are not picked up

Some network shares and container setups do not deliver file events. Set
`WATCH_POLLING=true` (and `WATCH_POLL_INTERVAL_MS` if five seconds is too
often). **Opnieuw indexeren** in Instellingen always does a full scan.
