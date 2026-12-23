---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-21T20:39:27Z"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-23T17:31:43Z"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-23T17:31:57Z"
  docs/phases/phase-01-configuracao-base/context.md: "2026-12-21T20:39:27Z"
  docs/phases/phase-02-auth/context.md: "2026-12-21T20:39:27Z"
  docs/phases/phase-02-auth-frontend/context.md: "2026-12-21T20:39:27Z"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-12-21T20:39:27Z"
---

# phase-03-videos — Context

## Scope

**Phase name:** Upload e Processamento de Vídeos

**Capabilities** (literal, `docs/project-plan.md`):

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** _Not specified._

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** _None named explicitly in the phase body. project-plan.md does not mention `nestjs-project` or `next-frontend` for this phase._

**Deferred subprojects:** _None._

**Sequencing notes:** > Depende de: Fase 01, Fase 02

Phase intro (verbatim): "Upload de arquivos grandes sem travar o sistema, processamento automático do vídeo e geração de URL única."

**Neighbors (for boundary detection only):**

- **Phase 02:** Cadastro, Login e Gerenciamento de Conta. "> Depende de: Fase 01"
- **Phase 04:** Gerenciamento de Vídeos e Canal. "> Depende de: Fase 02, Fase 03"

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | phase | Backend | Message Queue for Video Processing Jobs | decided | A (BullMQ on Redis) | bullmq, @nestjs/bullmq |
| phase-03-videos/TD-02 | phase | Backend | 10GB Upload Protocol Without Passing Through the API | decided | A (S3 multipart with presigned part URLs) | — |
|     └─ Last revision: 2026-12-23 — `POST /videos/:id/upload/complete` só responde `400 INVALID_UPLOAD_PARTS` quando o st… | | | | | | |
| phase-03-videos/TD-03 | phase | Backend | S3 Client Library | decided | A (AWS SDK v3) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-04 | phase | Backend | Storage Endpoint Topology (internal vs. browser-facing URL) | decided | A (Internal + public endpoint keys) | — |
| phase-03-videos/TD-05 | phase | Backend | Video Worker Deployment Model | decided | A (Same codebase, separate entrypoint and service) | — |
| phase-03-videos/TD-06 | phase | Backend | FFmpeg/ffprobe Integration and Source Access | decided | A (System FFmpeg + spawn, presigned URL input) | — |
| phase-03-videos/TD-07 | phase | Backend | Streaming Format | decided | A (Progressive playback via HTTP Range) | — |
|     └─ Last revision: 2026-12-23 — O worker exige que o container real (detectado pelo ffprobe) bata com o `declared_mi… | | | | | | |
| phase-03-videos/TD-08 | phase | Backend | Stream and Download URL Delivery | decided | A (Short-lived presigned GET URLs) | — |
|     └─ Last revision: 2026-12-23 — `S3_URL_TTL_SECONDS` tem teto de 604800 s (7 dias), o limite do SigV4: acima disso o… | | | | | | |
| phase-03-videos/TD-09 | phase | Backend | Unique Video URL Identifier | decided | A (Random 11-char base62 ID) | — |
| phase-03-videos/TD-10 | phase | Backend | Video Status Lifecycle Model | decided | A (Two status columns) | — |
|     └─ Last revision: 2026-12-23 — Quando o update condicional do `completeUpload` afeta 0 linhas, o vídeo é rel… | | | | | | |
| phase-03-videos/TD-11 | phase | Backend | Processing Failure Handling and Abandoned Upload Cleanup | decided | A (Retries + unrecoverable + sweep + storage expiry) | — |
|     └─ Last revision: 2026-12-23 — Em `abortUpload`, depois do abort no storage (sucesso ou `NoSuchUpload`), o objeto `videos/<pu… | | | | | | |

_Source files:_

- phase-03-videos — `docs/decisions/technical-decisions-phase-03-videos.md` (scope_type: phase, related_phases: [3])

## Capability Coverage

| Capability (from project-plan.md) | Covered by |
|-----------------------------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-03, phase-03-videos/TD-04 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-05 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02, phase-03-videos/TD-04, phase-03-videos/TD-11 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-10 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-05, phase-03-videos/TD-06, phase-03-videos/TD-10, phase-03-videos/TD-11 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-05, phase-03-videos/TD-06 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-09 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-04, phase-03-videos/TD-07, phase-03-videos/TD-08 |
| Download do vídeo pelo usuário | phase-03-videos/TD-04, phase-03-videos/TD-08 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** A (BullMQ). It is the only option with an official NestJS 11 module and built-in retry, backoff and unrecoverable-failure semantics, which TD-11 needs. B is a solid choice if avoiding Redis matters more than Nest integration. Pick B if the transactional enqueue is valued.
**Libraries:** bullmq, @nestjs/bullmq

### phase-03-videos/TD-02

**Recommendation:** A (presigned multipart). It is the only option where video bytes skip the API, it needs no extra service, and it behaves the same on MinIO and S3. Part size is a policy to fix here: e.g. 16 MiB parts give about 640 parts for 10GB, well under S3's 10,000-part limit and above its 5 MiB minimum.
**Libraries:** —

**Revisions:**
- 2026-12-23 — `presignUploadPart` assina o `ContentLength` de cada parte: `UPLOAD_PART_SIZE_BYTES` (16 MiB) nas partes cheias e `declared_size_bytes - (part_count - 1) * UPLOAD_PART_SIZE_BYTES` na última. Rationale: a review 2 (docs/revisions/revision-2-upload-part-size-unbounded.md) mostrou que cada URL aceita até 5 GiB, então o limite de 10 GiB só era conferido no `/upload/complete`. Conferido no MinIO local: com `ContentLength`, `content-length` entra em `X-Amz-SignedHeaders` e um PUT de outro tamanho recebe 403. O cliente passa a ter de enviar cada parte com o tamanho exato. Presigned POST foi descartado porque não serve para `UploadPart`. A Option A continua a mesma; o Con "o tamanho total é garantido pela API, não pelo storage" deixa de valer por parte.
- 2026-12-23 — `CreateVideoDto.filename` rejeita caracteres de controle (`\p{Cc}`, inclusive `\u0000`) e limita o tamanho a 255 code points (`Array.from(filename).length`), com resposta 400. Rationale: a review 2 (docs/revisions/revision-2-filename-validation-500.md) mostrou dois valores que passam pelo `@Length` e quebram o insert em `original_filename varchar(255)`, respondendo 500. A Option A continua a mesma; isto só detalha a validação do início do upload.
- 2026-12-23 — `POST /videos/:id/upload/complete` só responde `400 INVALID_UPLOAD_PARTS` quando o storage recusa as partes: `InvalidPart`, `InvalidPartOrder`, `EntityTooSmall` e `NoSuchUpload` sem o objeto gravado. Qualquer outro erro do `CompleteMultipartUpload` (rede, timeout, 5xx, credenciais) sobe como 5xx e o vídeo continua em `uploading`, para o cliente repetir a chamada. O log passa a trazer nome, código, status HTTP e mensagem do erro. Rationale: a review 3 (docs/revisions/revision-3-complete-upload-storage-errors-as-400.md) mostrou que um erro transitório levava o cliente a reenviar até 10 GiB. A Option A continua a mesma.

### phase-03-videos/TD-03

**Recommendation:** A. TD-02/A depends on presigned `UploadPart` and `ResponseContentDisposition`, which only the AWS SDK covers cleanly, and it is the same client in prod.
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

### phase-03-videos/TD-04

**Recommendation:** A. It is the only option that respects both the Docker service-name rule and direct client↔storage traffic. The new key set (e.g. `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `REDIS_HOST`, `REDIS_PORT`) is decided here once.
**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** A. It matches the diagram's separate container while keeping one codebase for the `videos` domain (single-responsibility at module level, no duplicated entity).
**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** A. The phase only needs metadata and one frame, which ffprobe/ffmpeg read with HTTP Range from a presigned internal URL, with no 10GB copy and no deprecated wrapper.
**Libraries:** —

### phase-03-videos/TD-07

**Recommendation:** A. The capability asks for playback without a full download, which HTTP Range on the original already gives. HLS can be added later as an extra artifact without changing the upload or ID contracts.
**Libraries:** —

**Revisions:**
- 2026-12-22 — Accepted upload formats restricted to browser-streamable containers: MP4 (H.264 + AAC) and WebM (VP8/VP9 + Opus/Vorbis). The MIME type is checked against the allowlist at upload initiation (rejected before any part URL is signed), and the worker re-checks the real container/codecs with ffprobe; anything outside the allowlist goes to `failed` via TD-11's unrecoverable path. No remux: MP4s with `moov` at the end are accepted as-is (the browser does one extra range seek), so Option B's full read/write is still avoided. _Rationale:_ Option A's playback depends on the uploaded codec/container (already noted in its Cons); this pins the allowlist and where it is enforced, closing validation MD-1 of phase-03-videos without changing the decided option.
- 2026-12-23 — O worker exige que o container real (detectado pelo ffprobe) bata com o `declared_mime_type` (`video/mp4` ↔ mp4, `video/webm` ↔ webm); se não bater, `failed`/`UNSUPPORTED_FORMAT` pelo caminho unrecoverable do TD-11. _Rationale:_ a review 1 (docs/revisions/revision-1-container-mime-type-mismatch.md) mostrou que um WebM declarado como `video/mp4` chega a `ready`. Como a Option A serve o original sem remux e o objeto guarda o Content-Type declarado, o stream sairia com o header errado e players que confiam nele recusariam o arquivo. Rejeitar é melhor que reescrever o Content-Type do objeto: o contrato do upload fica coerente e não há escrita extra no storage. A Option A e a allowlist de 2026-12-22 continuam as mesmas. Só a comparação com o tipo declarado é nova.

### phase-03-videos/TD-08

**Recommendation:** A. The owner-only rule (and phase 04 visibility) stays enforced in one place, the API, while bytes flow client↔storage directly.
**Libraries:** —

**Revisions:**
- 2026-12-23 — `S3_URL_TTL_SECONDS` tem teto de 604800 s (7 dias), o limite do SigV4: acima disso o `getSignedUrl` rejeita toda assinatura. O worker deixa de usar essa variável e assina a URL interna de ffprobe/ffmpeg com um TTL próprio de 900 s (`WORKER_PRESIGN_TTL_SECONDS`); cada tentativa do job assina uma URL nova, então o TTL só cobre um probe e uma extração de frame. Rationale: a review 3 (docs/revisions/revision-3-presign-ttl-unbounded.md) mostrou que o mesmo TTL servia ao playback e ao worker, e um valor fora da faixa quebrava um dos dois. A Option A continua a mesma.

### phase-03-videos/TD-09

**Recommendation:** A. It gives YouTube-like short URLs, stays unguessable for unlisted videos, and lets the database enforce uniqueness, with no new dependency.
**Libraries:** —

### phase-03-videos/TD-10

**Recommendation:** A. Processing and publication are independent state machines, and modeling them apart now lets phase 04 add `published` and visibility without migrating phase 03's states.
**Libraries:** —

**Revisions:**
- 2026-12-23 — Transições do `completeUpload` (`uploading → processing` e `uploading → failed`/`SIZE_MISMATCH`) passam a ser condicionais a `processing_status = uploading`. Rationale: a review 1 achou uma race com `abortUpload`/sweeper (docs/revisions/revision-1-complete-upload-race-condition.md). O update filtra por `{ id, processing_status: UPLOADING }`. Se `affected === 0`, lança `InvalidUploadStateException` e apaga o objeto já completado no storage. No caminho de sucesso, limpa `failure_reason`. A Option A continua a mesma: as duas colunas seguem, e só a guarda de transição de `processing_status` fica explícita.
- 2026-12-23 — Quando o update condicional do `completeUpload` afeta 0 linhas, o vídeo é relido antes de decidir o que fazer com o objeto. Se a linha não existe (abort) ou está `failed` (sweeper), apaga o objeto completado e lança `InvalidUploadStateException`. Se está `processing`, não apaga nada e segue o caminho idempotente: re-publica o job (deduplicado por `jobId`) e responde 202. Se está `ready`, não apaga nada e lança `InvalidUploadStateException`. Rationale: a validação AMB-4 de phase-03-videos mostrou que a revisão anterior, lida ao pé da letra, apagaria o objeto vivo quando um retry do cliente (timeout de rede, duplo clique) chega depois de outra chamada já ter feito a transição. A Option A continua a mesma; isto só detalha o ramo `affected === 0` da revisão anterior.

### phase-03-videos/TD-11

**Recommendation:** A. The queue provides retry, backoff and unrecoverable semantics, storage expires orphaned parts, and one sweep covers both stuck states. Leaving them out leaves videos stuck and silent storage cost.
**Libraries:** —

**Revisions:**
- 2026-12-23 — Falha terminal apaga objeto e thumbnail; o catch do `initiateUpload` aborta o multipart; o sweeper não fica preso no mesmo lote. Rationale: a review 1 achou três pontos (docs/revisions/revision-1-failed-videos-orphan-storage.md, revision-1-initiate-upload-cleanup-leak.md, revision-1-sweeper-batch-starvation.md). (1) Toda transição para `failed` (`UNSUPPORTED_FORMAT`, `PROBE_FAILED`, `THUMBNAIL_FAILED`, `UPLOAD_ABANDONED` com objeto já completo, além do `SIZE_MISMATCH` que já fazia isso) apaga `videos/<public_id>` e a thumbnail, se existir. Sem isso, até 10 GiB ficam no bucket sem nenhuma rotina que limpe. (2) No catch do `initiateUpload`, se `multipart_upload_id` já foi definido, chama `abortMultipartUpload`. A limpeza fica num try/catch próprio, para que o erro original seja sempre relançado. (3) O lote do sweep não pode ser monopolizado por registros que ele pula (job ainda pendente, abort falhando): pagina por keyset sobre `(updated_at, id)` até esgotar, ou exclui esses registros da consulta. A Option A continua a mesma. Só a cobertura da limpeza e a forma de varrer os registros ficam explícitas.
- 2026-12-23 — Em `abortUpload`, depois do abort no storage, com sucesso ou com `NoSuchUpload`, o objeto `videos/<public_id>` também é apagado. O delete condicional da linha (`processing_status = uploading`) e o `deleteObject` rodam sempre na mesma transação, nesta ordem: se `affected === 0`, responde 409 sem chamar o `deleteObject`; se o `deleteObject` falhar, a transação é desfeita, o erro sobe e a linha fica para nova tentativa. Qualquer outro erro do abort sobe antes da transação. Rationale: a review 2 (docs/revisions/revision-2-abort-upload-orphan-object.md) mostrou que um `complete` que falhou antes do update deixa até 10 GiB sem nenhuma linha apontando. A limpeza não pode depender de `NoSuchUpload`: na implementação do SI-03.20 verificou-se que o MinIO responde sucesso ao `AbortMultipartUpload` de um upload já concluído ou inexistente. A correção sugerida na review (`headObject` + `deleteObject` antes de apagar a linha) também foi ajustada: sem travar a linha antes, um `complete` concorrente poderia passá-la a `processing` e perder o objeto. O `headObject` é dispensável, porque o `DeleteObject` é idempotente. A Option A continua a mesma.

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — Official, core-team-maintained, guaranteed NestJS 11 compatibility. The `registerAs()` factory pattern solves the TypeORM CLI sharing problem: the factory function can be imported as a plain function by `data-source.ts` while also serving as a DI injection token inside NestJS. Building a custom module recreates solved functionality; third-party packages carry maintenance risk.

**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — First-class integration with `@nestjs/config` via `validationSchema`, requiring zero custom wiring. Handles string-to-number coercion natively. Using a different tool for env validation vs. request validation is reasonable — env config is validated once at startup, DTOs are validated per-request. Zod is elegant but adds a third validation paradigm to the project.

**Libraries:** `joi@^17.x`

### phase-01-configuracao-base/TD-03

**Recommendation:** Option B (Namespaced/grouped with registerAs) — The project roadmap explicitly calls for auth, email, and storage in upcoming phases. Namespaced configs provide clear file boundaries per domain, typed injection via `ConfigType<typeof databaseConfig>`, and natural scalability. The `registerAs()` factory is dual-purpose: DI token inside NestJS and plain importable function for `data-source.ts`. Initial files for Phase 01: `src/config/database.config.ts`, `src/config/app.config.ts`.

**Libraries:** —

### phase-01-configuracao-base/TD-04

**Recommendation:** Option A (Shared registerAs factory) — Natural outcome of choosing `@nestjs/config` with `registerAs`. The factory is already callable by design. `data-source.ts` imports it, calls `dotenv.config()`, then calls the factory. Zero duplication, minimal code, no extra abstraction.

**Libraries:** `dotenv` (transitive via `@nestjs/config`)

### phase-02-auth/TD-01

**Recommendation:** Argon2id — For a greenfield project in 2026, Argon2id is the OWASP-recommended choice. The native build dependency is a one-time Docker setup cost. The project has no legacy constraints favoring bcrypt. OWASP minimum: 19MiB memory, 2 iterations.

**Libraries:** `argon2@^0.41.x`

### phase-02-auth/TD-02

**Recommendation:** Option A (@nestjs/passport) — The project plan includes only email/password auth for now, but the plugin architecture costs little and future phases may add social login. Aligns with official NestJS docs, making onboarding and maintenance easier.

**Note:** Decision deliberately diverged from the Recommendation during implementation — custom guards were preferred over `@nestjs/passport` to keep the dependency surface smaller; social login is not on the near-term roadmap, so the plugin-architecture benefit did not justify the extra abstraction layer.

**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-03

**Recommendation:** Option A (Refresh Token Rotation) — Provides the strongest security model with automatic theft detection. The DB write overhead is acceptable for a video platform (auth refresh is infrequent vs. video operations). PostgreSQL is already in the stack, so no new infrastructure needed. Race conditions can be mitigated with a short grace period for the old token.

**Libraries:** —

### phase-02-auth/TD-04

**Recommendation:** Option B (Random Opaque Tokens in DB) — Revocability is important: when a user requests a new password reset, previous tokens should be invalidated. The DB table is trivial to implement, and the tokens table can also serve future needs (e.g., API keys). Keeps email tokens decoupled from the JWT auth system.

**Libraries:** —

### phase-02-auth/TD-05

**Recommendation:** Option A (@nestjs-modules/mailer) — Best NestJS integration with minimal boilerplate. Supports SMTP (matching the architecture diagram), works with MailHog/Mailpit for local development without external dependencies, and scales to any SMTP provider in production. Template engine support (Handlebars) simplifies email formatting. No vendor lock-in.

**Libraries:** `@nestjs-modules/mailer@^2.x`, `handlebars@^4.x`

### phase-02-auth/TD-06

**Recommendation:** Option A (class-validator + class-transformer) — This is a backend-only project (no shared schemas with frontend), so Zod's single-source-of-truth advantage is less impactful. class-validator is the documented NestJS approach, and the project already uses decorators extensively (TypeORM entities, NestJS DI). Fewer integration surprises with NestJS 11.

**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Option A (Custom Domain Exception Filter) — Provides machine-readable error codes that the Next.js frontend can switch on, without the overhead of RFC 9457's URI-based type system. The project is single-consumer (first-party frontend), so a simple `{ statusCode, error, message }` format with domain codes balances clarity and simplicity. The custom filter cost is low — two small files.

**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** Option A (@nestjs/throttler) — Native NestJS integration is decisive: the guard system allows scoping rate limiting to `AuthModule` only via module-level `APP_GUARD`, with `@SkipThrottle()` for exemptions. The project is single-instance with no distributed requirements, so in-memory storage is sufficient. Using express-rate-limit would bypass NestJS's DI and guard lifecycle for no clear benefit.

**Libraries:** `@nestjs/throttler@^6.x`

### phase-02-auth/TD-09

**Recommendation:** Option B (Opaque) — Since DB lookup is mandatory (TD-03), JWT signature adds no security value. Opaque tokens are shorter, leak no data, and are simpler to generate.

**Note:** Decision deliberately diverged from the Recommendation — JWT was kept to reuse the access-token signing/verification infrastructure (`@nestjs/jwt`), trading token size and base64-readability for a single token format across the codebase.

**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-10

**Recommendation:** Option A — The platform is a video sharing service with URL-based channel handles. A strict `[a-z0-9_]` allowlist is the simplest and most portable choice: no extra dependencies, no edge cases around hyphen positioning, and the `user_<random>` fallback provides a valid handle even for extreme email prefixes. Hyphens can always be added in a future iteration if user feedback justifies it.

**Libraries:** —

### phase-02-auth-frontend/TD-01

**Recommendation:** Three reasons. (1) **Architectural fit.** The strict-BFF model in `next-frontend-config-base/TD-03` already nominates the Route Handler as the only NestJS caller; cookie-based sessions are the natural match, and Auth.js's framework adds layers between the BFF and the cookie that buy nothing because the backend is the auth authority — Auth.js's value (DB adapters, OAuth providers, magic-link, `getServerSession` helpers) is mostly unused in this configuration. (2) **Smaller blast radius.** A ~50-LOC session helper is grep-friendly, debuggable, and test-friendly via the existing MSW+BFF integration test pattern; a misconfigured Auth.js callback is a longer fault-isolation loop. (3) **Compatibility with Next.js 16 / React 19.** Built-in `next/headers` `cookies()` is the canonical primitive both runtimes already use; Auth.js v5 versions track Next.js majors with a lag, adding compatibility risk that Option A does not have. Option C is rejected as unsafe (`localStorage` for refresh tokens) and architecturally regressive (loses RSC personalization).
**Libraries:** —

### phase-02-auth-frontend/TD-02

**Recommendation:** Three reasons. (1) **Defense in depth on the cookie content** — `httpOnly` blocks JS, encryption blocks accidental log/proxy inspection; the marginal cost is one ~3KB dep. (2) **Single cookie to manage** simplifies logout (one `session.destroy()` call) and avoids the orphan-cookie failure mode of Option A. (3) **Room to carry minimal user metadata** (`userId`, `email`, `channelSlug`) lets `app/layout.tsx` RSC render the authenticated chrome (avatar, channel name) without a per-render `/auth/me` round-trip — Phase 04+ gains compound here. Option A is a viable downgrade if the team rejects `iron-session` for any reason; the migration A→B (or B→A) is a one-Route-Handler refactor with no test changes downstream because the BFF interface is unchanged. Option C is rejected: it solves a problem (server-side revocation) the project does not have at the cost of infrastructure the project does not own.
**Libraries:** iron-session

### phase-02-auth-frontend/TD-03

**Recommendation:** The single-flight detail is non-trivial and goes in the helper from day one — tested by MSW with a "two concurrent intercepted upstream calls; one refresh expected" assertion. Option B's client-driven pattern is rejected because it doesn't replace Option A (RSC still needs server-side refresh) — adopting B means doing both. Option C's pre-emptive timer is rejected because the failure modes (multiple tabs, sleep/wake) outweigh the latency saving and force a `"use client"` shell near the root.
**Libraries:** —

### phase-02-auth-frontend/TD-04

**Recommendation:** Three reasons. (1) **Decoupled from TD-05** — works with Route Handlers OR Server Actions; the form code does not change if TD-05 is revisited later. (2) **Aligned with shadcn's canonical form primitive** — the project already commits to `radix-nova` shadcn (`components.json`); `npx shadcn@latest add form` produces react-hook-form wrappers; choosing react-hook-form means using the supported primitive instead of hand-rolling around it. (3) **Zod-first developer ergonomics match the rest of the FE foundation** — `next-frontend-config-base/TD-01` chose Zod 4 for env; the same schemas-as-source-of-truth pattern carries to forms with zero new validator paradigm. Option B is rejected for impedance with shadcn's primitive and for over-investing in progressive-enhancement that the strict-BFF model does not require. Option C is rejected for the per-field boilerplate and the loss of client-side feedback on a project that values quick, type-safe form iteration.
**Libraries:** react-hook-form, @hookform/resolvers

### phase-02-auth-frontend/TD-05

**Recommendation:** Three reasons. (1) **Strict-BFF alignment.** `next-frontend-config-base/TD-03` named Route Handlers as the BFF surface; Option A keeps every mutation visible under `app/api/**`. (2) **Test scaffold already exists** — `next-frontend/CLAUDE.md` § Testing and `next-frontend-msw-foundation` were authored for Route-Handlers-as-functions; Option A reuses them with zero invention. (3) **Single mutation surface** — Phase 02 sets the precedent for Phases 03–07; uniformity beats per-mutation idiom-picking when the cost of inconsistency compounds (Option C). Option B has real ergonomic appeal for the simplest forms but fragments the BFF surface and forces test-pattern reinvention; if the team later wants progressive enhancement for specific forms, the migration A→B is per-form and doesn't require touching unrelated routes — A is the safer default and the cheaper baseline.
**Libraries:** —

### phase-02-auth-frontend/TD-06

**Recommendation:** Two reinforcing reasons. (1) **No first-render flicker, no round-trip** — the session is delivered in the same response as the page HTML; the Client Provider hydrates with the correct initial state; users never see "Login" briefly turn into their avatar. (2) **No new BFF endpoint** — the cookie is the source of truth, RSC reads it, the Provider broadcasts it; the BFF surface stays minimal. The `router.refresh()` requirement after mid-session mutations is a small price (one line in the relevant mutation handler) for the structural benefits. Option B is rejected for the double-read-and-flicker; Option C is dominated by Option B and rejected.
**Libraries:** —

### phase-02-auth-frontend/TD-07

**Recommendation:** Three reasons. (1) **First-paint-correct** — the user sees the right outcome on the first paint, no skeleton, no flicker. (2) **Single integration pattern across both flows** — confirmation is RSC-only; reset is RSC + Client form (TD-04, TD-05 patterns reused) — both share the "RSC owns the token, Client Component owns the input" split. (3) **Email-prefetch behavior** is solved at the backend's idempotent-confirmation level (a small note for `/plan-build` to confirm; not a separate TD). Option B's Route-Handler-as-link-target adds redirects for no clean gain. Option C is dominated.
**Libraries:** —

### openapi-docs-nestjs/TD-01

**Recommendation:** A (`@nestjs/swagger`) — é a única opção que preserva as decisões anteriores (`class-validator` em TD-06 de phase-02-auth) sem re-platform; o CLI plugin com `classValidatorShim: true` aproveita os decoradores `class-validator` existentes para inferir schemas, mantendo o boilerplate baixo. Nestia tem mérito técnico real mas o custo de migração do stack de validação inviabiliza-a sem uma decisão upstream de supersede de TD-06. Manual authoring é descartado.
**Libraries:** @nestjs/swagger

**Revisions:**
- 2026-05-12 — Esclarece que o CLI plugin (`classValidatorShim: true`) cobre apenas inferência de schemas de DTOs a partir de `class-validator`; documentação de operações, respostas tipadas por status code, contratos de erro (alinhados ao envelope de phase-02-auth/TD-07) e exemplos exigem decoradores explícitos (`@ApiOperation`, `@ApiResponse`, `@ApiBody`, `@ApiParam`, `@ApiQuery`, `@ApiExtraModels`). _Rationale:_ openapi.json gerado pelo bootstrap atual está genérico — sem detalhes de parâmetros, schemas de retorno por status, nem contratos de erro — porque a base instalada se apoiou só na introspecção automática. Esta revisão fixa que enriquecimento via decoradores explícitos faz parte da Option A escolhida, não é trabalho fora do escopo do TD.

### openapi-docs-nestjs/TD-02

**Recommendation:** C (Ambos) — o custo marginal sobre Option A é apenas um npm script (~15 linhas) e o benefício é uma fundação correta para futura integração FE (codegen offline) sem perder a UI interativa que dev/QA usam. Option B sozinho pune a experiência de desenvolvimento em dev/local; Option A sozinho compromete o pipeline de codegen futuro. Combinar é dominante.
**Libraries:** —

### openapi-docs-nestjs/TD-03

**Recommendation:** B (Apenas em dev/staging) — alinha com a postura defensiva já estabelecida em phase 02 e não compromete consumidores legítimos (o `openapi.json` commitado em TD-02 cumpre o papel de "spec consultável fora da UI"). Re-abrir como Option A ou C é trivial no futuro se um caso de uso de API pública aparecer.
**Libraries:** —

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`. _(from phase 01)_
- Env variables are validated by a Joi schema in `src/config/env.validation.ts`, passed to `ConfigModule.forRoot({ validationSchema, ... _(from phase 01)_
- Config is injected into modules via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`; the same factory is importable as a plain function... _(from phase 01)_
- `data-source.ts` loads `.env` via `import 'dotenv/config'` at the top, then imports `databaseConfig` and calls it as a plain function. _(from phase 01)_
- Database connection parameters (host, port, etc.) are sourced from a single `databaseConfig` factory — never duplicated between `AppModule` and... _(from phase 01)_
- `TypeOrmModule.forRootAsync` is used (not `forRoot`), with `imports: [ConfigModule]`, `inject: [databaseConfig.KEY]`, `useFactory` returning options... _(from phase 01)_

## Inherited Deferred Capabilities

| Capability | Status | Origin phase | Rationale |
|-----------|--------|--------------|-----------|
| Telas de frontend | deferred | phase-01-configuracao-base | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| Telas de cadastro, login, confirmação de conta e recuperação de senha | deferred | phase-02-auth | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| "Confirmação de conta via e-mail com link de ativação" | deferred | phase-02-auth-frontend | deferred_to_next_phase — UI landing screen de-scoped 2026-05-14; FE confirmation flow (TD-07) picked up by a future phase. BE side unchanged in `phase-02-auth`. |
| "Logout" | deferred | phase-02-auth-frontend | deferred_to_next_phase — logout button lives inside authenticated chrome (typically Phase 04). Phase 02 still implements POST `/api/auth/logout` (BFF route handler + `session.destroy()`) so the contract is ready when the chrome lands. |
| "Recuperação de senha (destination screen / set-new-password)" | deferred | phase-02-auth-frontend | deferred_to_next_phase — `/forgot-password` ships this phase sending the e-mail; the reset-password destination screen is absent from Figma → link destination remains a 404 until a later phase delivers the screen via `/screen-inventory` extension run. Documented as a known gap. |
| "Telas de cadastro, login, confirmação de conta e recuperação de senha" | deferred | phase-02-auth-frontend | a tela de confirmação da conta não será implementada nesta fase corrente, será adiada — the umbrella bullet's full coverage requires the confirmação and reset-password destination screens; both are deferred per Non-UI rows above. The 3 ship-this-phase telas (signup, login, forgot-password) are inventoried and covered by their own verbs; the umbrella bullet itself is deferred to the phase that lands the missing screens. |

## Non-UI / Deferred Capabilities

_None._

## Testing Requirements

### nestjs-project

| Artifact type | Required layers |
|---------------|-----------------|
| Entity (`*.entity.ts`) | Integration: constraints, defaults, `select: false` |
| Service with branching + DB | Unit: branch logic (mock repo) + Integration: DB contract |
| Service with DB only (no branching) | Integration: DB contract |
| Service with configured lib (JWT, cache) | Unit: real lib with test config |
| Service with side-effect dep (email, storage) | Integration: real capture service (Mailpit) or local adapter |
| Module with configured imports | Unit: compilation test |
| Controller | E2E only — do NOT write unit tests |
| DTO | E2E: one validation wiring test per endpoint |
| Guard (delegates to service for business logic) | E2E + Unit if complex internal logic |
| Guard (simple, delegates to Passport) | E2E only |
| Strategy (Passport) | E2E via guard |
| Pipe (custom transformation/validation) | Unit |
| Interceptor (response transform, logging) | Unit and/or E2E |
| Exception Filter | Unit + E2E |
| Middleware | E2E |
