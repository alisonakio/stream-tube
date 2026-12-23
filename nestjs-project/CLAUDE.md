# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`
- **Redis:** `docker compose exec redis redis-cli ping` — expect `PONG`
- **MinIO:** `docker compose ps -a minio minio-init` — `minio` healthy and `minio-init` exited with code 0

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000`
- `video-worker` — same image, runs `npm run start:worker` (starts with the stack, no ports)
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `redis` — Redis 7 (BullMQ queue), port `6379`
- `minio` — S3-compatible object storage, ports `9000` (API) and `9001` (console)
- `minio-init` — one-shot container that creates the bucket and exits
- `mailpit` — SMTP `1025`, web UI `8025`

The stack needs a `.env` copied from `.env.example` (Compose reads the `S3_*` values from it). `video-worker` does not watch files: restart it after changing code (`docker compose restart video-worker`). On a fresh clone it keeps restarting until `npm install` has run.

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build
npm run start:worker                     # Video worker (already run by the video-worker service)
npm run migration:run                    # Apply database migrations

npm test                                 # Unit tests
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (always with --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

## Videos (upload and processing)

Decisions: `docs/decisions/technical-decisions-phase-03-videos.md`. Plan: `docs/phases/phase-03-videos/`.

| Path | Content |
|---|---|
| `src/videos/` | HTTP API, `Video` entity, upload lifecycle, `process-video` publisher |
| `src/storage/` | `StorageService`, the only entry point to the object storage |
| `src/worker.ts`, `src/worker/` | Worker process: queue consumer, ffmpeg/ffprobe, stuck-videos sweeper |

### Endpoints

All require a Bearer token and only see videos of the caller's own channel (anything else is `404 VIDEO_NOT_FOUND`). `:id` is the 11-character `public_id`, not the UUID.

| Endpoint | Success | Purpose |
|---|---|---|
| `POST /videos` | 201 | Create the draft and open a multipart upload (returns `part_size_bytes`, `part_count`) |
| `POST /videos/:id/upload/part-urls` | 200 | Presigned URLs, up to 100 parts per request |
| `POST /videos/:id/upload/complete` | 202 | Close the upload, check the size, queue processing |
| `DELETE /videos/:id/upload` | 204 | Abort the upload and delete the draft |
| `GET /videos/:id` | 200 | Status and metadata |
| `GET /videos/:id/stream-url` | 200 | Presigned GET (the storage answers Range requests) |
| `GET /videos/:id/download-url` | 200 | Presigned GET as attachment |

The global rate limit (10 requests per minute per route) applies to these endpoints.

### Upload and lifecycle

File bytes go client → storage, never through the API. Limits: 10 GiB, `video/mp4` or `video/webm`, 16 MiB parts. `processing_status` goes `uploading` → `processing` → `ready` or `failed` (`failure_reason` says why). `publication_status` only has `draft`.

- Status changes are conditional updates on the current status; check `affected` before acting on the result.
- Accepted formats: MP4 with H.264/AAC, WebM with VP8/VP9 and Opus/Vorbis (audio optional). The container must match the declared MIME type.
- Each part URL is signed for the exact part size; the storage answers `403` to a PUT of any other size.
- A video can also go from `uploading` straight to `failed` (size mismatch or abandoned upload). `failure_reason` is one of `SIZE_MISMATCH`, `UNSUPPORTED_FORMAT`, `PROBE_FAILED`, `THUMBNAIL_FAILED`, `UPLOAD_ABANDONED`, `PROCESSING_TIMEOUT`.
- Domain error codes: `VIDEO_NOT_FOUND`, `VIDEO_NOT_READY`, `INVALID_UPLOAD_STATE`, `INVALID_UPLOAD_PARTS`, `UPLOAD_SIZE_MISMATCH`.
- Resuming an upload relies on the client keeping the ETags and asking for URLs of the missing parts; there is no endpoint that lists uploaded parts.
- A video that the worker or the sweeper marks `failed` has its object and thumbnail deleted. A size mismatch deletes the object on `complete`.

### Storage

Keys: `videos/<public_id>` and `thumbnails/<public_id>.jpg`. There are two S3 endpoints: `S3_ENDPOINT` for server calls (`http://minio:9000`) and `S3_PUBLIC_ENDPOINT` for the presigned URLs handed to the client, which is why the latter is the one value that uses `localhost`.

### Queue and worker

- Queue `video-processing` (BullMQ on Redis). Job `process-video` `{ videoId }`, `jobId` = video id, 3 attempts with exponential backoff.
- The worker probes the file, saves the metadata, generates the thumbnail and marks the video `ready`.
- Job `sweep-stuck-videos` runs every 15 minutes: fails uploads older than `VIDEO_UPLOAD_WINDOW_HOURS` and handles videos in `processing` longer than `VIDEO_PROCESSING_WINDOW_MINUTES` (re-publishes a lost job, or fails the video if its job failed).
- ffmpeg/ffprobe come from `Dockerfile.dev`.
- Tunables (defaults): `S3_URL_TTL_SECONDS` 3600 (max 7 days), `QUEUE_PREFIX` `bull`, `VIDEO_UPLOAD_WINDOW_HOURS` 24, `VIDEO_PROCESSING_WINDOW_MINUTES` 60.
- Tests must use a `QUEUE_PREFIX` of their own so `video-worker` does not consume their jobs.

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
