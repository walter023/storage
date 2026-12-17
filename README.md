# Media API

Zero-dependency multi-project media upload, defensive transcoding, and quota-managed storage API built with native TypeScript on **Node.js 24 LTS**.

Designed to run behind a global **Caddy** reverse proxy on a single hardened Linux VPS with S3-style project isolation on local NVMe storage.

---

## Core Design Principles

- **Zero third-party npm packages:** `dependencies: {}` and `devDependencies: {}`. Uses only Node.js built-in modules (`node:http`, `node:crypto`, `node:fs/promises`, `node:child_process`, `node:sqlite`, `node:test`, `node:assert/strict`) and native TypeScript type stripping (`node src/server.ts`).
- **Defensive image processing (CDR):** Validates real file magic bytes (`JPEG`, `PNG`, `WebP`), inspects pixel dimensions via `vipsheader` (anti pixel-bomb), and re-encodes via Debian-signed `libvips-tools` (`vipsthumbnail`, executed via `execFile` with no shell) to strip EXIF/GPS metadata and output lightweight WhatsApp-grade WebP pairs (`full` + `thumb`).
- **Multi-project isolation:** Each project authenticates with a 256-bit Bearer token stored only as SHA-256 hashes (`tokenSha256s` for zero-downtime rotation) compared via `crypto.timingSafeEqual`. Project identity is derived exclusively from the token, never from client-supplied parameters.
- **Quota enforcement & 50% pruning:** Tracks project usage in native `node:sqlite` (WAL mode) and atomically prunes oldest files down to 50% of the configured project quota (5–10 GB).
- **Private-mode ready (fail-closed):** Supports `visibility: "public" | "private"` per project through a decoupled `UrlBuilder` boundary so projects can transition to temporary HMAC-signed URLs without moving files.
- **Self-managed zero-third-party deployment:** Read-only GitHub SSH Deploy Key + local Docker build + healthcheck verification + instant image rollback.

---

## Repository Layout

```text
api/
├── src/
│   ├── server.ts            # Process bootstrap, HTTP timeouts, graceful shutdown
│   ├── app.ts               # Dependency-injected HTTP router and request pipeline
│   ├── config.ts            # Strict loader/validator for projects.json
│   ├── auth.ts              # Bearer SHA-256 timing-safe auth + token rotation
│   ├── rate-limit.ts        # Bounded per-IP token bucket (via Caddy X-Real-IP)
│   ├── http-utils.ts        # HttpError, JSON responses, byte-counted streaming
│   ├── image.ts             # Magic bytes, vipsheader bounds check, vipsthumbnail
│   ├── storage.ts           # StorageAdapter, UrlBuilder (fail-closed), atomic disk writes
│   ├── db.ts                # node:sqlite index and oldest-50% prune selection
│   ├── concurrency.ts       # Global encode semaphore + per-project async mutex
│   ├── handlers/            # upload, stats, delete, health
│   └── cli/                 # gen-token.ts, reconcile.ts
├── test/                    # Unit & HTTP tests (node:test) + Docker libvips integration
├── config/                  # projects.example.json (real projects.json stays out of git)
├── deploy/                  # deploy.sh (tag deploy + rollback), backup.sh (VACUUM INTO)
├── Dockerfile               # node:24-slim + libvips-tools, UID 10001, HEALTHCHECK
└── compose.yml              # init: true, read_only, cap_drop: ALL, limits, caddy_net
```

---

## Planned Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Verifies SQLite (`SELECT 1`) and media directory read/write access |
| `POST` | `/v1/upload` | Bearer | Uploads raw image bytes, re-encodes `full` + `thumb` WebP, enforces quota |
| `GET` | `/v1/stats` | Bearer | Returns file count and byte usage for the authenticated project |
| `DELETE` | `/v1/media/:id` | Bearer | Deletes a media pair belonging strictly to the authenticated project |

---

## Commands (Node.js 24+)

```bash
# Run unit and HTTP tests (zero npm dependencies)
node --run test

# Run Docker/libvips integration tests
node --run test:integration

# Generate a 256-bit Bearer token and its SHA-256 hash
node --run gen-token
```
