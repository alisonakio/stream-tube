---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-22
scope_description: "Upload and processing of videos: object storage access and topology, background queue and worker, 10GB direct-to-storage resumable upload, FFmpeg/ffprobe metadata + thumbnail extraction, unique short video URL, streaming and download delivery, processing status lifecycle and failure handling."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/`: owns the video entity and its status lifecycle, upload signing/completion/abort endpoints, queue producer, the video worker (FFmpeg/ffprobe), unique ID generation, and stream/download URL issuance. Also gets new Compose services (MinIO, Redis, worker).

Out of scope: `next-frontend/`. This phase is backend-only; the API is exercised by an HTTP client (`api.http`, `curl`, e2e tests).

Given (not reopened): object storage is S3-compatible (MinIO in dev, S3 in prod).

---

## TD-01: Message Queue for Video Processing Jobs

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The architecture diagram leaves the queue "TBD". The API publishes a job after an upload finishes, and the worker consumes it. Retries, backoff, and failed-job inspection drive TD-11.

**Options:**

### Option A: BullMQ on Redis (`bullmq` + `@nestjs/bullmq`)
- Redis-backed job queue with first-party Nest integration (`@Processor` / `WorkerHost`). Built-in `attempts` + exponential `backoff`, `UnrecoverableError` to skip retries, stalled-job recovery, concurrency per worker.
- **Pros:** Official Nest module. Retry, backoff and dead-letter (failed set) come built in. Job progress events. Redis can also back `@nestjs/throttler` storage later.
- **Cons:** Adds Redis to the stack (one more Compose service, persistence config in prod).

### Option B: pg-boss on the existing PostgreSQL
- Job queue stored in Postgres tables (`SKIP LOCKED`). Retries, backoff, and expiration supported.
- **Pros:** No new infrastructure, since PostgreSQL is already in the stack. Job enqueue can share the transaction that creates or updates the video row (no dual-write).
- **Cons:** No official Nest module (manual provider wiring). Smaller ecosystem. Polling-based, which is fine at this scale.

### Option C: RabbitMQ (`@nestjs/microservices` RMQ transport or `amqplib`)
- AMQP broker with acks, DLX and TTL-based retries.
- **Pros:** Mature broker. Language-agnostic if the worker ever leaves Node.
- **Cons:** Heaviest option. Retry with backoff needs a DLX + TTL setup. Nest's RMQ transport is message-oriented, not job-oriented (no job state or progress).

**Recommendation:** A (BullMQ). It is the only option with an official NestJS 11 module and built-in retry, backoff and unrecoverable-failure semantics, which TD-11 needs. B is a solid choice if avoiding Redis matters more than Nest integration. Pick B if the transactional enqueue is valued.

**Decision:** A (BullMQ on Redis)

**Libraries:** bullmq, @nestjs/bullmq

---

## TD-02: 10GB Upload Protocol Without Passing Through the API

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** Bytes must not flow through Nest. The upload must survive connection drops (project-plan § Pontos de Atenção: "permita retomar em caso de falha de conexão"). A single presigned PUT is not viable: S3 caps a single PUT at 5GB. The API owns the handshake, including abort.

**Options:**

### Option A: S3 multipart upload with presigned part URLs
- The API calls `CreateMultipartUpload` and returns an `uploadId`. It then signs `UploadPart` URLs in batches. The client PUTs parts directly to storage and reports ETags, and the API calls `CompleteMultipartUpload`. To resume, the client asks the API for `ListParts` and uploads only the missing parts. An abort endpoint calls `AbortMultipartUpload`.
- **Pros:** Zero video bytes through Nest. Native to S3 and MinIO, so the prod path is the same. Resumable per part. Parallel parts. Signing traffic is small JSON.
- **Cons:** The client holds the chunk/ETag bookkeeping. Total size is enforced by the API (it signs at most N parts for the declared size and checks `HeadObject` at completion), not by storage.

### Option B: tus protocol via a `tusd` sidecar container with S3 backend
- A separate `tusd` service (Go binary) accepts tus uploads and writes to S3/MinIO. Its hooks (HTTP) notify the API on create/finish for auth and enqueue.
- **Pros:** Open resumable-upload standard. Mature clients (`tus-js-client`, Uppy). The server-side resume state is handled for you.
- **Cons:** Bytes pass through one more service (not the API, but a new hop you must scale in prod). Auth must be bridged via hooks. Adds a container and a protocol on top of S3.

### Option C: tus inside Nest (`@tus/server` + `@tus/s3-store`)
- Mount the tus handler in the Nest Express app, with S3Store streaming parts to MinIO.
- **Pros:** Single codebase, and auth reuses existing guards.
- **Cons:** **Violates the requirement**: all 10GB pass through the API process. Listed only as a contrast.

**Recommendation:** A (presigned multipart). It is the only option where video bytes skip the API, it needs no extra service, and it behaves the same on MinIO and S3. Part size is a policy to fix here: e.g. 16 MiB parts give about 640 parts for 10GB, well under S3's 10,000-part limit and above its 5 MiB minimum.

**Decision:** A (S3 multipart with presigned part URLs)

**Revisions:**
- 2026-12-23 — A retomada não usa `ListParts`: a API não expõe esse endpoint. O cliente guarda o `ETag` de cada parte enviada, pede novas URLs apenas para as partes que faltam (`/upload/part-urls`) e envia todos os pares no `/upload/complete`. Um cliente que perder os ETags reenvia essas partes. Listar as partes pela API fica como evolução futura. A Option A continua a mesma.
- 2026-12-23 — `presignUploadPart` assina o `ContentLength` de cada parte: `UPLOAD_PART_SIZE_BYTES` (16 MiB) nas partes cheias e `declared_size_bytes - (part_count - 1) * UPLOAD_PART_SIZE_BYTES` na última. Rationale: a review 2 (docs/revisions/revision-2-upload-part-size-unbounded.md) mostrou que cada URL aceita até 5 GiB, então o limite de 10 GiB só era conferido no `/upload/complete`. Conferido no MinIO local: com `ContentLength`, `content-length` entra em `X-Amz-SignedHeaders` e um PUT de outro tamanho recebe 403. O cliente passa a ter de enviar cada parte com o tamanho exato. Presigned POST foi descartado porque não serve para `UploadPart`. A Option A continua a mesma; o Con "o tamanho total é garantido pela API, não pelo storage" deixa de valer por parte.
- 2026-12-23 — `CreateVideoDto.filename` rejeita caracteres de controle (`\p{Cc}`, inclusive `\u0000`) e limita o tamanho a 255 code points (`Array.from(filename).length`), com resposta 400. Rationale: a review 2 (docs/revisions/revision-2-filename-validation-500.md) mostrou dois valores que passam pelo `@Length` e quebram o insert em `original_filename varchar(255)`, respondendo 500. A Option A continua a mesma; isto só detalha a validação do início do upload.
- 2026-12-23 — `POST /videos/:id/upload/complete` só responde `400 INVALID_UPLOAD_PARTS` quando o storage recusa as partes: `InvalidPart`, `InvalidPartOrder`, `EntityTooSmall` e `NoSuchUpload` sem o objeto gravado. Qualquer outro erro do `CompleteMultipartUpload` (rede, timeout, 5xx, credenciais) sobe como 5xx e o vídeo continua em `uploading`, para o cliente repetir a chamada. O log passa a trazer nome, código, status HTTP e mensagem do erro. Rationale: a review 3 (docs/revisions/revision-3-complete-upload-storage-errors-as-400.md) mostrou que um erro transitório levava o cliente a reenviar até 10 GiB. A Option A continua a mesma.

---

## TD-03: S3 Client Library

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The API signs multipart and GET URLs, and the worker reads source files and writes thumbnails. One client library serves both.

**Options:**

### Option A: AWS SDK v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`)
- Modular SDK. `getSignedUrl(client, new UploadPartCommand(...))` presigns any command. MinIO via `endpoint` + `forcePathStyle: true`.
- **Pros:** Presigns any S3 command (UploadPart, GetObject with `ResponseContentDisposition`). Same code for MinIO and S3. Typed.
- **Cons:** Larger dependency surface (modular, but several packages).

### Option B: MinIO JS client (`minio`)
- MinIO's own SDK, S3-compatible.
- **Pros:** Small, simple API for put/get/presigned GET/PUT.
- **Cons:** Its presign helpers do not cover per-part `UploadPart` signing, which TD-02/A needs, so you would reimplement SigV4 or mix SDKs. Ties code naming to the dev backend.

**Recommendation:** A. TD-02/A depends on presigned `UploadPart` and `ResponseContentDisposition`, which only the AWS SDK covers cleanly, and it is the same client in prod.

**Decision:** A (AWS SDK v3)

**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

---

## TD-04: Storage Endpoint Topology (internal vs. browser-facing URL)

**Scope:** Backend

**Capability:** Transversal — covers: Serviço de armazenamento de arquivos (vídeos e thumbnails); Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance; Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** Containers reach MinIO as `minio:9000` (Docker rule), but an external client can only reach a host-published address (`localhost:9000` in dev, a public host in prod). A SigV4 presigned URL signs the host, so a URL signed for `minio:9000` fails for the client. This becomes a canonical env-key contract across the Joi schema, `.env.example`, compose and runtime code.

**Options:**

### Option A: Two endpoint keys (`S3_ENDPOINT` internal + `S3_PUBLIC_ENDPOINT` for presigning)
- Server-side I/O (worker reads/writes, `CompleteMultipartUpload`, `HeadObject`) uses the internal endpoint. URLs handed to clients are presigned with a second client configured with the public endpoint.
- **Pros:** Correct under the Docker networking rule. Prod just sets both to the S3 endpoint. No proxy hop.
- **Cons:** Two client instances and one more env key.

### Option B: Proxy storage through the API
- Clients talk only to Nest, which forwards to MinIO.
- **Pros:** A single public origin and no presigning.
- **Cons:** 10GB uploads and every stream pass through the API process, which breaks the phase requirement.

### Option C: Single endpoint with a hostname alias (host `/etc/hosts` maps `minio` → 127.0.0.1)
- Every party uses `http://minio:9000`.
- **Pros:** One client and one key.
- **Cons:** Needs manual machine setup per developer. Leaks a dev workaround into onboarding. Brittle.

**Recommendation:** A. It is the only option that respects both the Docker service-name rule and direct client↔storage traffic. The new key set (e.g. `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `REDIS_HOST`, `REDIS_PORT`) is decided here once.

**MinIO image:** the official community images are no longer published and the upstream repository is archived. Use a maintained image (e.g. Chainguard's `minio`) pinned by digest; validate the pull before the infra SI.

**Decision:** A (Internal + public endpoint keys)

---

## TD-05: Video Worker Deployment Model

**Scope:** Backend

**Capability:** Transversal — covers: Serviço de processamento em segundo plano (filas); Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** The diagram shows a separate "Video Worker" container. FFmpeg work is CPU-heavy and must not starve API requests. The worker also needs the video entity, TypeORM config and storage client that live in `nestjs-project/`.

**Options:**

### Option A: Same Nest codebase, separate entrypoint and Compose service
- `src/worker.ts` boots `NestFactory.createApplicationContext(WorkerModule)` (no HTTP server). A `video-worker` Compose service runs it from an image with FFmpeg installed. The API registers only the queue producer.
- **Pros:** Reuses entities, config namespaces, the Joi schema and the test infrastructure. Scales and restarts independently of the API. Matches the diagram.
- **Cons:** Two entrypoints, and modules must be split so the API does not load the processor.

### Option B: In-process processor inside the API
- The `@Processor` runs within the `nestjs-api` process.
- **Pros:** Simplest. One process and one image.
- **Cons:** FFmpeg child processes and their event-loop work compete with API latency. Cannot scale processing separately. Contradicts the diagram.

### Option C: Separate project/subproject (e.g. `video-worker/`)
- Independent package, possibly another language.
- **Pros:** Full isolation.
- **Cons:** Duplicates the entity, config and DB access. A new subproject with its own lint, test and CI. Overkill now.

**Recommendation:** A. It matches the diagram's separate container while keeping one codebase for the `videos` domain (single-responsibility at module level, no duplicated entity).

**Decision:** A (Same codebase, separate entrypoint and service)

---

## TD-06: FFmpeg/ffprobe Integration and Source Access

**Scope:** Backend

**Capability:** Transversal — covers: Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** The worker needs `ffprobe` (duration, resolution, codecs; also confirms the file is a real video) and `ffmpeg` (one frame → JPEG/WebP thumbnail). Two coupled choices: how to invoke the binaries, and how they read a source of up to 10GB.

**Options:**

### Option A: System FFmpeg in the worker image + `child_process.spawn`, reading the source via a presigned GET URL
- Install `ffmpeg` via the image's package manager. Spawn `ffprobe -print_format json -show_format -show_streams <url>` and `ffmpeg -ss <t> -i <url> -frames:v 1 ...`. FFmpeg's HTTP input uses Range requests, so it reads only headers and the seeked region, not 10GB.
- **Pros:** No wrapper dependency. JSON output is easy to type. No local disk needed for 10GB files, and processing starts immediately.
- **Cons:** Hand-written arg building and stderr/exit-code handling. Network reads depend on storage availability (covered by retries, TD-11).

### Option B: Same binaries, but download the source to worker scratch disk first
- Stream the object to a temp file, then run ffprobe/ffmpeg on the local path.
- **Pros:** Local I/O is predictable. Works for any container layout.
- **Cons:** 10GB of disk and transfer per job just to read metadata and one frame. Slower, and scratch-space sizing becomes an ops concern.

### Option C: `fluent-ffmpeg` wrapper (+ `ffmpeg-static` / `ffprobe-static` binaries)
- Chainable JS API over the binaries.
- **Pros:** Familiar API, less arg plumbing.
- **Cons:** **Deprecated on npm and archived on GitHub.** Callback-based. Not a sound new dependency.

**Recommendation:** A. The phase only needs metadata and one frame, which ffprobe/ffmpeg read with HTTP Range from a presigned internal URL, with no 10GB copy and no deprecated wrapper.

**Decision:** A (System FFmpeg + spawn, presigned URL input)

---

## TD-07: Streaming Format

**Scope:** Backend

**Capability:** Reprodução via streaming (sem necessidade de download completo)

**Context:** Playback must start without downloading the whole file. Whether the worker transcodes decides worker cost, stored artifacts and the player the frontend needs (phase 05 builds the player UI on top of this).

**Options:**

### Option A: Progressive playback of the original file via HTTP Range
- The `<video>` element points at the object URL, and storage serves `206 Partial Content`. No transcoding.
- **Pros:** Zero extra processing and storage. Native `<video>`, no player library. Download (TD-08) reuses the same object.
- **Cons:** No adaptive bitrate. Browser playback depends on the uploaded codec/container (restrict accepted types to browser-playable MP4 (H.264/AAC) / WebM, validated by ffprobe). MP4s with `moov` at the end need an extra range seek before playback.

### Option B: Progressive playback of a remuxed "faststart" MP4
- The worker runs `ffmpeg -c copy -movflags +faststart` into a second object (no re-encode).
- **Pros:** Fast first frame for every MP4.
- **Cons:** Reads and writes the full file (up to 10GB) per upload and doubles storage. Gain is small, since browsers already seek for `moov`.

### Option C: HLS (transcode into segmented renditions)
- The worker transcodes into `.m3u8` + segments at several bitrates. The frontend uses `hls.js` (native on Safari).
- **Pros:** Adaptive bitrate, the "YouTube-like" result. Plays any input codec after transcoding.
- **Cons:** Heavy CPU per upload (hours for long 10GB inputs). Multiplies storage. Needs a player library plus signed access to many segment URLs (conflicts with TD-08/A per-object presigning). Out of proportion to phase scope.

**Recommendation:** A. The capability asks for playback without a full download, which HTTP Range on the original already gives. HLS can be added later as an extra artifact without changing the upload or ID contracts.

**Decision:** A (Progressive playback via HTTP Range)

**Revisions:**

- 2026-12-22 — Accepted upload formats restricted to browser-streamable containers: MP4 (H.264 + AAC) and WebM (VP8/VP9 + Opus/Vorbis). The MIME type is checked against the allowlist at upload initiation (rejected before any part URL is signed), and the worker re-checks the real container/codecs with ffprobe; anything outside the allowlist goes to `failed` via TD-11's unrecoverable path. No remux: MP4s with `moov` at the end are accepted as-is (the browser does one extra range seek), so Option B's full read/write is still avoided. _Rationale:_ Option A's playback depends on the uploaded codec/container (already noted in its Cons); this pins the allowlist and where it is enforced, closing validation MD-1 of phase-03-videos without changing the decided option.
- 2026-12-23 — O worker exige que o container real (detectado pelo ffprobe) bata com o `declared_mime_type` (`video/mp4` ↔ mp4, `video/webm` ↔ webm); se não bater, `failed`/`UNSUPPORTED_FORMAT` pelo caminho unrecoverable do TD-11. _Rationale:_ a review 1 (docs/revisions/revision-1-container-mime-type-mismatch.md) mostrou que um WebM declarado como `video/mp4` chega a `ready`. Como a Option A serve o original sem remux e o objeto guarda o Content-Type declarado, o stream sairia com o header errado e players que confiam nele recusariam o arquivo. Rejeitar é melhor que reescrever o Content-Type do objeto: o contrato do upload fica coerente e não há escrita extra no storage. A Option A e a allowlist de 2026-12-22 continuam as mesmas. Só a comparação com o tipo declarado é nova.

---

## TD-08: Stream and Download URL Delivery

**Scope:** Backend

**Capability:** Transversal — covers: Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** The client needs a URL for playback and for download. In this phase only the video's owner (the channel's user) can stream or download it; public and unlisted visibility arrive in phase 04. The API must stay out of the byte path.

**Options:**

### Option A: Short-lived presigned GET URLs issued by the API on demand
- Authenticated `GET /videos/:id/stream` / `/download` checks ownership and that the video is `ready`, then returns a presigned GET (e.g. 1–6 h TTL) built with the public endpoint (TD-04). Download adds `ResponseContentDisposition: attachment; filename=...`. Anyone holding the URL can use it until it expires.
- **Pros:** Private bucket, so access rules live in the API. Range requests work on presigned GETs. Download gets a proper filename without proxying.
- **Cons:** URLs expire (a long session needs a refresh). URLs are not CDN-cache-friendly as-is.

### Option B: Public-read bucket prefix with stable object URLs
- Ready videos are copied or tagged public. The URL is just `S3_PUBLIC_ENDPOINT/bucket/key`.
- **Pros:** Simplest, cacheable, no expiry.
- **Cons:** Anyone with the key gets the file forever. Cannot revoke when a video becomes draft or is deleted. Visibility rules move into bucket policy.

### Option C: Stream through the API (Nest pipes `GetObject` with Range)
- **Pros:** Full control and stable URLs.
- **Cons:** Every byte of every view passes through Nest. Contradicts the diagram's direct "Streams" edge and "sem impacto na performance".

**Recommendation:** A. The owner-only rule (and phase 04 visibility) stays enforced in one place, the API, while bytes flow client↔storage directly.

**Decision:** A (Short-lived presigned GET URLs)

**Revisions:**
- 2026-12-23 — `S3_URL_TTL_SECONDS` tem teto de 604800 s (7 dias), o limite do SigV4: acima disso o `getSignedUrl` rejeita toda assinatura. O worker deixa de usar essa variável e assina a URL interna de ffprobe/ffmpeg com um TTL próprio de 900 s (`WORKER_PRESIGN_TTL_SECONDS`); cada tentativa do job assina uma URL nova, então o TTL só cobre um probe e uma extração de frame. Rationale: a review 3 (docs/revisions/revision-3-presign-ttl-unbounded.md) mostrou que o mesmo TTL servia ao playback e ao worker, e um valor fora da faixa quebrava um dos dois. A Option A continua a mesma.

---

## TD-09: Unique Video URL Identifier

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Each video needs a short public ID that never collides (project-plan § Pontos de Atenção). It appears in frontend routes (e.g. `/watch/{id}`), API paths and probably storage keys. Unlisted videos (phase 04) depend on the ID not being guessable.

**Options:**

### Option A: Random 11-char base62 ID from `node:crypto`, unique DB constraint + retry on conflict
- Generated at pre-registration (TD-10), stored in a `public_id` column with a `UNIQUE` index (internal PK unchanged). 62^11 ≈ 5×10^19 keyspace. On a unique violation, regenerate.
- **Pros:** Short, URL-safe, unguessable (safe for unlisted). No dependency. The DB guarantees "never conflicts".
- **Cons:** A collision is theoretically possible but handled by the constraint+retry.

### Option B: UUID (v4/v7) as the public ID
- **Pros:** Zero design work, often the PK already.
- **Cons:** 36-char URLs, against the "URL curta" requirement.

### Option C: Sqids/Hashids encoding of a sequential integer
- **Pros:** Short, collision-free by construction.
- **Cons:** Reversible and enumerable: anyone can walk IDs and find unlisted videos. Ties the public ID to the PK.

**Recommendation:** A. It gives YouTube-like short URLs, stays unguessable for unlisted videos, and lets the database enforce uniqueness, with no new dependency.

**Decision:** A (Random 11-char base62 ID)

---

## TD-10: Video Status Lifecycle Model

**Scope:** Backend

**Capability:** Transversal — covers: Pré-cadastro automático do vídeo como rascunho ao iniciar o upload; Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** The video row is created as a draft when the upload starts, then moves through upload → processing → ready/failed. Phase 04 adds draft → published and public/unlisted. API clients read the status, and the phase 04 dashboard lists it. How these dimensions are modeled now decides whether phase 04 needs a status-model migration.

**Options:**

### Option A: Two orthogonal columns: `processing_status` (now) + `publication_status` (draft only in this phase, `published` added in phase 04)
- `processing_status`: `uploading → processing → ready | failed`. `publication_status`: `draft` (default). Rules like "publishable only when ready" combine both.
- **Pros:** Each dimension has its own transitions, so phase 04 adds values without touching processing. A draft that failed processing is representable. Simple queries. The challenge's `rascunho → processando → pronto/erro` maps to `draft`+`uploading` → `processing` → `ready`/`failed`; status is read with `GET /videos/:id`.
- **Cons:** Two enums to keep consistent, plus guard logic for invalid combinations.

### Option B: Single combined enum (`uploading | processing | failed | draft | published`)
- **Pros:** One column, one switch.
- **Cons:** Mixes independent concerns ("ready but draft" vs "published"). Phase 04 must rework transitions. Re-processing a published video is not representable.

### Option C: Single column + status history table (event log)
- **Pros:** Audit trail of every transition and error.
- **Cons:** Extra table and write path for history nobody asked for in this phase.

**Recommendation:** A. Processing and publication are independent state machines, and modeling them apart now lets phase 04 add `published` and visibility without migrating phase 03's states.

**Decision:** A (Two status columns)

**Revisions:**
- 2026-12-23 — Transições do `completeUpload` (`uploading → processing` e `uploading → failed`/`SIZE_MISMATCH`) passam a ser condicionais a `processing_status = uploading`. Rationale: a review 1 achou uma race com `abortUpload`/sweeper (docs/revisions/revision-1-complete-upload-race-condition.md). O update filtra por `{ id, processing_status: UPLOADING }`. Se `affected === 0`, lança `InvalidUploadStateException` e apaga o objeto já completado no storage. No caminho de sucesso, limpa `failure_reason`. A Option A continua a mesma: as duas colunas seguem, e só a guarda de transição de `processing_status` fica explícita.
- 2026-12-23 — Quando o update condicional do `completeUpload` afeta 0 linhas, o vídeo é relido antes de decidir o que fazer com o objeto. Se a linha não existe (abort) ou está `failed` (sweeper), apaga o objeto completado e lança `InvalidUploadStateException`. Se está `processing`, não apaga nada e segue o caminho idempotente: re-publica o job (deduplicado por `jobId`) e responde 202. Se está `ready`, não apaga nada e lança `InvalidUploadStateException`. Rationale: a validação AMB-4 de phase-03-videos mostrou que a revisão anterior, lida ao pé da letra, apagaria o objeto vivo quando um retry do cliente (timeout de rede, duplo clique) chega depois de outra chamada já ter feito a transição. A Option A continua a mesma; isto só detalha o ramo `affected === 0` da revisão anterior.

---

## TD-11: Processing Failure Handling and Abandoned Upload Cleanup

**Scope:** Backend

**Capability:** Transversal — covers: Processamento automático do vídeo após upload (extração de duração e metadados); Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Depends on:** TD-01, TD-10

**Context:** Two failure classes. Processing errors are either transient (storage or network hiccup) or permanent (not a video, unsupported codec). Uploads can also be abandoned midway, leaving incomplete multipart parts (storage cost) and `uploading` rows forever. Also, the upload can complete and publishing the job can fail (dual write), and a job can be delivered more than once.

**Options:**

### Option A: Queue retries + classified permanent failure + storage lifecycle and stale-row sweep
- Jobs enqueued with e.g. `attempts: 3`, exponential backoff. ffprobe "no video stream / unsupported codec" throws an unrecoverable error (no retry). The final failure sets `processing_status=failed` + `failure_reason`. Job ID = video ID and an idempotent worker (same thumbnail key, overwrite the row) make duplicate delivery harmless. The completion endpoint is idempotent, and a periodic sweep re-publishes `processing` rows that have no job. The same sweep marks rows stuck in `uploading`. Orphaned parts: S3 uses an `AbortIncompleteMultipartUpload` lifecycle rule; MinIO ignores that rule, so dev relies on `stale_uploads_expiry` (default 24h).
- **Pros:** Uses built-in queue and storage features. Clear user-visible terminal state. Bounded storage leakage.
- **Cons:** The sweep needs a scheduler (a repeatable queue job covers it). Thresholds must be tuned.

### Option B: Retries only; manual cleanup
- **Pros:** Least code.
- **Cons:** Orphaned multipart parts accumulate invisibly (they bill as storage). Stuck `uploading` drafts clutter the phase 04 dashboard. Permanent errors waste retries.

### Option C: Fail fast (no retries) + user-triggered "reprocess"
- **Pros:** Simple, and the user is in control.
- **Cons:** Transient storage or network errors become user-facing failures. Still needs abandoned-upload cleanup.

**Recommendation:** A. The queue provides retry, backoff and unrecoverable semantics, storage expires orphaned parts, and one sweep covers both stuck states. Leaving them out leaves videos stuck and silent storage cost.

**Decision:** A (Retries + unrecoverable + sweep + storage expiry)

**Revisions:**
- 2026-12-23 — Falha terminal apaga objeto e thumbnail; o catch do `initiateUpload` aborta o multipart; o sweeper não fica preso no mesmo lote. Rationale: a review 1 achou três pontos (docs/revisions/revision-1-failed-videos-orphan-storage.md, revision-1-initiate-upload-cleanup-leak.md, revision-1-sweeper-batch-starvation.md). (1) Toda transição para `failed` (`UNSUPPORTED_FORMAT`, `PROBE_FAILED`, `THUMBNAIL_FAILED`, `UPLOAD_ABANDONED` com objeto já completo, além do `SIZE_MISMATCH` que já fazia isso) apaga `videos/<public_id>` e a thumbnail, se existir. Sem isso, até 10 GiB ficam no bucket sem nenhuma rotina que limpe. (2) No catch do `initiateUpload`, se `multipart_upload_id` já foi definido, chama `abortMultipartUpload`. A limpeza fica num try/catch próprio, para que o erro original seja sempre relançado. (3) O lote do sweep não pode ser monopolizado por registros que ele pula (job ainda pendente, abort falhando): pagina por keyset sobre `(updated_at, id)` até esgotar, ou exclui esses registros da consulta. A Option A continua a mesma. Só a cobertura da limpeza e a forma de varrer os registros ficam explícitas.
- 2026-12-23 — Em `abortUpload`, depois do abort no storage, com sucesso ou com `NoSuchUpload`, o objeto `videos/<public_id>` também é apagado. O delete condicional da linha (`processing_status = uploading`) e o `deleteObject` rodam sempre na mesma transação, nesta ordem: se `affected === 0`, responde 409 sem chamar o `deleteObject`; se o `deleteObject` falhar, a transação é desfeita, o erro sobe e a linha fica para nova tentativa. Qualquer outro erro do abort sobe antes da transação. Rationale: a review 2 (docs/revisions/revision-2-abort-upload-orphan-object.md) mostrou que um `complete` que falhou antes do update deixa até 10 GiB sem nenhuma linha apontando. A limpeza não pode depender de `NoSuchUpload`: na implementação do SI-03.20 verificou-se que o MinIO responde sucesso ao `AbortMultipartUpload` de um upload já concluído ou inexistente. A correção sugerida na review (`headObject` + `deleteObject` antes de apagar a linha) também foi ajustada: sem travar a linha antes, um `complete` concorrente poderia passá-la a `processing` e perder o objeto. O `headObject` é dispensável, porque o `DeleteObject` é idempotente. A Option A continua a mesma.

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Message queue | A — BullMQ on Redis | A |
| TD-02 | Backend | 10GB upload protocol | A — S3 multipart with presigned parts | A |
| TD-03 | Backend | S3 client library | A — AWS SDK v3 | A |
| TD-04 | Backend | Storage endpoint topology | A — internal + public endpoint keys | A |
| TD-05 | Backend | Worker deployment model | A — same codebase, separate entrypoint/service | A |
| TD-06 | Backend | FFmpeg integration & source access | A — system binaries + spawn, presigned URL input | A |
| TD-07 | Backend | Streaming format | A — progressive original via HTTP Range | A |
| TD-08 | Backend | Stream/download URL delivery | A — short-lived presigned GET | A |
| TD-09 | Backend | Unique video URL identifier | A — 11-char base62 + unique constraint | A |
| TD-10 | Backend | Status lifecycle model | A — processing + publication columns | A |
| TD-11 | Backend | Failure handling & cleanup | A — retries + unrecoverable + sweep + storage expiry | A |
