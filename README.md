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
media-api/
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
│   └── cli/                 # gen-token.ts, reconcile.ts, backup.ts
├── test/                    # Unit & HTTP tests (node:test) + Docker libvips integration
├── config/                  # projects.example.json (real projects.json stays out of git)
├── deploy/                  # deploy.sh (tag deploy + rollback), backup.sh (VACUUM INTO)
├── Dockerfile               # node:24-slim + libvips-tools, UID 10001, HEALTHCHECK
└── compose.yml              # init: true, read_only, cap_drop: ALL, limits, caddy_net
```

---

## HTTP API Client Contract

- **Base URL:** `https://<your-media-domain>` (HTTPS only).
- **Authentication:** All `/v1/*` endpoints require `Authorization: Bearer <PROJECT_TOKEN>` (a 64-char hex 256-bit secret, never committed to Git).
  - Project/bucket isolation is derived **exclusively from the Bearer token** on the server — do not send a `project` query parameter or header.
- **Upload Format:** `POST /v1/upload` accepts **raw image binary bytes** in the HTTP body (S3-style). **Do NOT send `multipart/form-data` or base64 JSON.**

### Endpoints Overview

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Verifies SQLite (`SELECT 1`) and media directory read/write access |
| `POST` | `/v1/upload` | Bearer | Uploads raw image bytes, re-encodes `full` + `thumb` WebP, enforces quota |
| `GET` | `/v1/stats` | Bearer | Returns file count and byte usage for the authenticated project |
| `DELETE` | `/v1/media/:id` | Bearer | Deletes a media pair belonging strictly to the authenticated project |
| `GET` / `HEAD` | `/m/<project>/{full\|thumb}/<id>.webp` | Public *(Phase 1)* | Immutable static WebP delivery served directly by Caddy (`:ro`) |

---

### 1. Upload Single Image — `POST /v1/upload`

- **Headers:**
  - `Authorization: Bearer <PROJECT_TOKEN>` *(required)*
  - `Content-Type: image/jpeg` (or `image/png`, `image/webp`, `application/octet-stream` — server validates real file **magic bytes**, never trusting extensions or `Content-Type`)
- **Body:** Raw binary bytes of a single `JPEG`, `PNG`, or `WebP` image.
- **Limits & Defensive Transcoding:**
  - Maximum payload size: **10 MiB** (`10,485,760` bytes), enforced at both Caddy and Node.js.
  - Maximum source dimensions: **16,384 px** per side and **100 MP** total pixels (anti pixel-bomb).
  - Server auto-rotates EXIF orientation, strips all EXIF/GPS/XMP metadata, and writes:
    - `full`: WebP, max `1600×1600` (no upscaling), quality `78`
    - `thumb`: WebP, max `360×360` (no upscaling), quality `72`
  - When total project bytes exceed `quotaBytes`, oldest pairs (excluding the newly uploaded file) are atomically pruned down to `<= 50%` of `quotaBytes`.
- **Example (`curl`):**
  ```bash
  curl -sS -X POST https://<your-media-domain>/v1/upload \
    -H "Authorization: Bearer $MEDIA_API_TOKEN" \
    --data-binary @photo.jpg
  ```
- **Success Response — `201 Created` (`application/json`):**
  ```json
  {
    "id": "a1b2c3d4e5f60718293a4b5c6d7e8f90",
    "project": "return-earn",
    "url": "https://<your-media-domain>/m/return-earn/full/a1b2c3d4e5f60718293a4b5c6d7e8f90.webp",
    "thumbnailUrl": "https://<your-media-domain>/m/return-earn/thumb/a1b2c3d4e5f60718293a4b5c6d7e8f90.webp",
    "fullBytes": 142310,
    "thumbBytes": 18420,
    "createdAt": 1765940000000,
    "prunedCount": 0
  }
  ```

### 2. Project Quota & Stats — `GET /v1/stats`

- **Headers:** `Authorization: Bearer <PROJECT_TOKEN>`
- **Success Response — `200 OK`:**
  ```json
  {
    "project": "return-earn",
    "visibility": "public",
    "fileCount": 12,
    "usedBytes": 1845200,
    "quotaBytes": 5368709120,
    "usagePercent": 0.03
  }
  ```

### 3. Delete Media Pair — `DELETE /v1/media/:id`

- **Headers:** `Authorization: Bearer <PROJECT_TOKEN>`
- **Path param:** `:id` must be a 32-character lowercase hex media ID owned by the authenticated project (cross-project IDs always return `404`).
- **Success Response — `200 OK`:**
  ```json
  {
    "deleted": true,
    "id": "a1b2c3d4e5f60718293a4b5c6d7e8f90"
  }
  ```

### 4. Health Check — `GET /health`

- **Auth:** None.
- **Responses:**
  - `200 OK`: `{ "status": "ok" }`
  - `503 Service Unavailable`: `{ "status": "unhealthy" }` (SQLite or media storage directory unavailable)

### 5. Public Media Delivery — `GET` / `HEAD` `url` & `thumbnailUrl`

- Served directly by Caddy from `/srv/media` mounted read-only (`:ro`).
- Only `*.webp` files and `GET`/`HEAD` methods are allowed; directory listing is disabled.
- Response headers include `Content-Type: image/webp`, `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: default-src 'none'; img-src 'self'`.

---

### Error Codes & Client Retry Policy

All API error responses return JSON `{ "error": "<message>" }` with `Cache-Control: no-store`:

| Status | Cause | Client Action |
| :--- | :--- | :--- |
| `400` | Empty request body or malformed `:id` | Do not retry; fix client input |
| `401` | Missing or invalid Bearer token | Do not retry; check token configuration |
| `404` | Unknown route or media ID not found in caller's project | Do not retry |
| `405` | Unsupported HTTP method (`Allow` header returned) | Do not retry |
| `413` | File exceeds 10 MiB limit | Do not retry; validate/compress client-side before upload |
| `415` | Disallowed file type (magic bytes not JPEG/PNG/WebP) | Do not retry |
| `422` | Corrupted image or exceeds `16384px` / `100 MP` bounds | Do not retry |
| `429` | Rate limit (`60` burst, `1 req/s` refill; or `10` failed auths/min) or encode queue full | **Retry** after waiting the `Retry-After` header seconds (max 3 attempts) |
| `501` | Project configured with `visibility: "private"` (reserved for signed URLs) | Do not retry |
| `503` | Transient service/storage outage | **Retry** with short exponential backoff |

---

### Client Guidelines: Single & Batch (Block) Uploads

Following the S3 object-upload model, the server exposes one atomic single-file upload endpoint (`POST /v1/upload`). Clients should expose both:

1. **Single upload (`uploadSingle`):** validate file size (`<= 10 MiB`) and format (`JPEG`/`PNG`/`WebP`), optionally pre-compress on mobile, send raw bytes to `POST /v1/upload`, return `{ id, url, thumbnailUrl, fullBytes, thumbBytes }`.
2. **Batch / block upload (`uploadBatch`):** process an array of files through a bounded worker pool with **concurrency = 2** (matching the server's 2-vCPU encode semaphore `Semaphore(2, 10)`):
   - Report per-file progress (`completed / total`).
   - Retry transient `429` (honoring `Retry-After`) and `503` per item.
   - Return partial results (`{ succeeded: [...], failed: [...] }`) so a single invalid/corrupt file never aborts the rest of the batch.

---

### Adding a New Project Bucket

1. Generate a dedicated 256-bit token and its SHA-256 hash:
   ```bash
   docker exec media-api node src/cli/gen-token.ts
   ```
2. Add the new project entry (using **only the SHA-256 hash**, never the raw token) to `/srv/apps/media-api/config/projects.json` on the VPS:
   ```json
   "my-other-app": {
     "tokenSha256s": ["<64-hex-sha256>"],
     "quotaBytes": 5368709120,
     "visibility": "public"
   }
   ```
3. Restart the container (`docker restart media-api`) — the API automatically creates `/srv/media/my-other-app/{full,thumb}` on startup.

---

## Local Commands (Node.js 24+)

```bash
# Run unit and end-to-end HTTP tests (zero npm dependencies)
node --run test

# Run Docker/libvips integration tests (requires libvips-tools)
node --run test:integration

# Generate a 256-bit Bearer token and its SHA-256 hash
node --run gen-token

# Inspect disk-vs-SQLite drift (dry-run by default; pass --apply to repair)
node --run reconcile
```

---

## Self-Managed VPS Deployment (Zero Third-Party CI/CD)

1. **Read-Only GitHub Deploy Key on VPS:**
   - Generate a dedicated Ed25519 key (`ssh-keygen -t ed25519 -f ~/.ssh/github_media_api_deploy -N ""`).
   - Add the public key to GitHub → *Settings → Deploy keys* with **read-only** access (leave *Allow write access* unchecked).
   - Map host alias `github-media-api` in `~/.ssh/config` and clone into `/srv/apps/media-api/repo`.
   - Keep `/srv/apps/media-api/config/projects.json` (`640 walter:media-api`), `/srv/apps/media-api/data/`, and `/srv/media/` **outside** the Git working tree.

2. **Caddy Real Client IP Header:**
   - Inside `handle /v1/*` in `/srv/caddy/Caddyfile`, forward the unspoofable peer IP:
     ```caddyfile
     reverse_proxy media-api:3000 {
         header_up X-Real-IP {remote_host}
     }
     ```

3. **Release & Deploy by Git Tag:**
   ```bash
   # From workstation:
   git tag v0.1.0 && git push origin v0.1.0

   # On VPS:
   /srv/apps/media-api/repo/deploy/deploy.sh v0.1.0
   ```
   `deploy.sh` checks out the tag, builds locally, runs all unit + real `libvips` tests inside an air-gapped hardened container (`--network=none --read-only`), snapshots the running image as `media-api:previous`, recreates the container, waits for Docker `HEALTHCHECK`, and automatically rolls back if health fails.

4. **Hot Backups & Reconciliation:**
   ```bash
   # Hot WAL-safe SQLite + config backup (7-day retention in /srv/backups/media-api)
   sudo /srv/apps/media-api/repo/deploy/backup.sh

   # Dry-run disk-vs-SQLite reconciliation inside running container
   docker exec media-api node src/cli/reconcile.ts
   ```
