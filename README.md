<p align="center">
  <img src="logo.jpeg" alt="CrossData — Universal Database Manager" width="220" />
</p>

<h1 align="center">CrossData</h1>

<p align="center">
  <strong>Universal Database Manager</strong><br />
  A database manager that runs in your browser and works with PostgreSQL, MySQL and MariaDB, SQLite, MongoDB and Redis.
</p>

## Start

You need Node.js 22.24 or newer.

```sh
npm install
npm run dev      # API on :4000, UI on http://localhost:5173
```

To run it as one process:

```sh
npm run build
npm start        # http://localhost:4000
```

## 1-Click Production Deploy (Ubuntu / Debian VPS)

Deploy CrossData with Node.js 22, hardened `systemd`, UFW firewall, and automatic HTTPS (Caddy) in one command:

```sh
curl -fsSL https://raw.githubusercontent.com/novhun/cross-db-panel/main/deploy.sh | sudo bash
```

**Single domain with built-in password login:**

```sh
curl -fsSL https://raw.githubusercontent.com/novhun/cross-db-panel/main/deploy.sh | sudo \
  DOMAIN='db.example.com' \
  AUTH_MODE='password' \
  ADMIN_USER='admin' \
  ADMIN_PASSWORD='choose-a-strong-password' \
  bash
```

**Wildcard domain with Multi-Tenant SSO (for Cloud / SaaS dashboards):**

```sh
curl -fsSL https://raw.githubusercontent.com/novhun/cross-db-panel/main/deploy.sh | sudo \
  DOMAIN='*.crossdata.example.com' \
  AUTH_MODE='sso' \
  CLOUDFLARE_API_TOKEN='your-cloudflare-dns-edit-token' \
  APP_NAME='CrossData' \
  bash
```

Re-run the same command anytime to update to the latest version while keeping your existing secrets and data.

## What it does

- Saves connections (host/port or connection strings for every engine), with passwords and connection strings encrypted (AES-256-GCM).
- Browses and manages databases, schemas, tables, views, collections, keys and columns/fields (create/drop databases and tables, add/rename/alter/drop columns).
- Shows table data with server-side paging, sorting and filters. Double-click a cell to edit it. Edits wait until you press **Save changes** (Ctrl+S or ⌘S).
- Runs SQL, MongoDB shell statements and Redis commands with autocomplete, a row limit, a time limit and a Cancel button. Ctrl+Enter or ⌘Enter runs the selection, or everything.
- Exports the loaded rows as CSV or JSON, backs up or restores full databases (`.sql`, `.json`, `.zip`, `.gz`), and converts or live-transfers databases between any supported engines.

## Security & Hosting Modes

- **Local mode (`AUTH_MODE=none`, default):** No login. The API listens on `127.0.0.1` only and refuses unknown hosts/origins.
- **Password mode (`AUTH_MODE=password`):** Enables a built-in sign-in screen backed by `ADMIN_USER` and `ADMIN_PASSWORD` with `HttpOnly` sessions.
- **Multi-tenant SSO / Embed mode (`AUTH_MODE=sso`):** Designed for cloud & SaaS dashboards. Accepts one-time AES-256-GCM encrypted launch tokens at `POST /api/sso/launch` using `SSO_SECRET`, opens an isolated in-memory session locked to a single database (never touching `backend/data`), and automatically disables SQLite and shared saved connections.
- **Wildcard hosts:** `ALLOWED_HOSTS` supports wildcard domains (e.g. `*.crossdata.example.com`) so each database session can run on its own isolated subdomain.
- **Docker:** Run `docker compose up -d` using the included `Dockerfile` and `docker-compose.yml` (includes a `/api/health` healthcheck).
- The encryption key is created at `backend/data/secret.key`, next to the data it protects. Anyone who can read that folder can decrypt the passwords. To keep the key elsewhere, set `ENCRYPTION_KEY`. If the key is lost, saved passwords must be entered again.
- A read-only connection guards against accidents. In PostgreSQL and MySQL a query can switch it off, so use a read-only database user when it matters.

Settings are described in `backend/.env.example`.

## Behaviour worth knowing

- Every run in a query tab gets its own session. A transaction left open at the end of a run is rolled back, so put `BEGIN` and `COMMIT` in the same run.
- Rows can be edited when the table has a primary key.
- SQL and Redis edits are saved together or not at all. MongoDB edits are applied one by one and stop at the first failure.
- MongoDB statements are parsed, not executed as JavaScript, so only literal arguments work (`ObjectId(…)`, `ISODate(…)` and similar are supported).
- Redis has no way to stop a running command. Cancel stops waiting for it.

## Code

```text
backend/src/
  adapters/     IDatabaseAdapter, the factory, and one adapter per engine
  db/           encrypted connection store
  routes/       HTTP endpoints and their zod schemas
  services/     open connections, running and cancelling queries
  middleware/   origin and host checks, error responses
  utils/        encryption, SQL building and splitting, shell parsers
frontend/src/
  components/   sidebar, connection dialog, query and table tabs, data grid
  lib/          API client, cell formatting, Monaco setup
  store/        Zustand store
```

To add an engine, implement `IDatabaseAdapter`, register it in `adapter.factory.ts`, add its name to `DB_TYPES`, and describe it in `frontend/src/lib/engines.ts`.

## Tests

```sh
npm test
```

SQLite and API tests always run. The others run when you point them at a server you can write to. They create and drop objects named `crossdb_*`:

```sh
TEST_POSTGRES_URL=postgres://user:pass@localhost:5432/test
TEST_MYSQL_URL=mysql://user:pass@localhost:3306/test
TEST_MONGO_URL=mongodb://localhost:27017    # uses and drops the database crossdb_test
TEST_REDIS_URL=redis://localhost:6379       # uses database 9
```
