---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-23T17:32:11Z"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-23T17:31:43Z"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-23T17:31:57Z"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver upload e processamento de vídeos: serviço de armazenamento de arquivos (vídeos e thumbnails) e serviço de processamento em segundo plano (filas), upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance com pré-cadastro automático do vídeo como rascunho ao iniciar o upload, processamento automático do vídeo após upload (extração de duração e metadados) com geração automática de thumbnail a partir de um frame do vídeo, URL única por vídeo sem conflito com outros vídeos, reprodução via streaming (sem necessidade de download completo) e download do vídeo pelo usuário — entregando upload de até 10GB funcional, processamento automático, streaming funcionando e URLs únicas geradas.

---

## Step Implementations

### SI-03.1 — Infra: MinIO, Redis e configuração de storage/fila

**Description:** Sobe os serviços de infraestrutura da fase (object storage S3-compatível e Redis) e cria as chaves de configuração validadas que todo o resto consome.

**Technical actions:**

1. Adicionar ao `nestjs-project/compose.yaml` os serviços `minio` (imagem mantida, fixada por digest, com healthcheck, volume e `MINIO_API_STALE_UPLOADS_EXPIRY=24h`) e `redis` (healthcheck + volume), e um serviço one-shot que cria o bucket. O MinIO ignora a regra `AbortIncompleteMultipartUpload`; ela vale só para o S3 em produção (per `phase-03-videos/TD-04`, `phase-03-videos/TD-11`)
2. Criar `src/config/storage.config.ts` (`registerAs('storage')`: `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_URL_TTL_SECONDS` com default 3600 e máximo 604800, o limite do SigV4) e `src/config/queue.config.ts` (`registerAs('queue')`: `REDIS_HOST`, `REDIS_PORT`, `QUEUE_PREFIX` com default `bull`, usado como `prefix` do BullMQ para os testes não disputarem jobs com o `video-worker`) (per `phase-03-videos/TD-04`, `phase-01-configuracao-base/TD-03`)
3. Estender `src/config/env.validation.ts` (Joi) com as novas chaves obrigatórias; hosts usam os nomes de serviço do Compose (`minio`, `redis`), nunca `localhost` — exceto `S3_PUBLIC_ENDPOINT`, que é o endereço visto pelo cliente (per `phase-03-videos/TD-04`, `phase-01-configuracao-base/TD-02`)
4. Instalar `bullmq` + `@nestjs/bullmq@^11` (a 12 é só ESM e não carrega no Jest do projeto) e registrar `BullModule.forRootAsync` no `AppModule` com `inject: [queueConfig.KEY]` (per `phase-03-videos/TD-01`)
5. Atualizar `.env.example` com as novas chaves (valores de dev, sem segredos reais)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `env.validation` | Integration: rejeita boot sem as chaves de storage/fila; aceita o conjunto completo | `src/config/env.validation.integration-spec.ts` |
| `AppModule` (BullModule root) | Unit: compilation test com config de teste | `src/app.module.spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- `docker compose up -d` deixa `minio` e `redis` com status healthy, e o bucket configurado existe
- O serviço `minio` sobe com `stale_uploads_expiry` de 24h, que expira uploads multipart incompletos
- A API recusa iniciar quando qualquer chave `S3_*` ou `REDIS_*` está ausente, nomeando a chave na mensagem de erro
- A API inicia e conecta ao Redis com o `.env` de dev completo

---

### SI-03.2 — Criar StorageModule (AWS SDK v3)

**Description:** Encapsula todo acesso ao object storage num serviço único, com endpoint interno para tráfego servidor↔storage e endpoint público para URLs assinadas que o cliente usa.

**Technical actions:**

1. Instalar `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner` (per `phase-03-videos/TD-03`)
2. Criar `src/storage/storage.service.ts` com dois `S3Client` — interno (`S3_ENDPOINT`, `forcePathStyle`) e público (`S3_PUBLIC_ENDPOINT`, só para presign); ambos com `requestChecksumCalculation: 'WHEN_REQUIRED'` (per `phase-03-videos/TD-04`)
3. Implementar `createMultipartUpload`, `presignUploadPart`, `completeMultipartUpload`, `abortMultipartUpload`, `presignGet(key, { public, contentDisposition?, expiresIn })`, `putObject`, `headObject`, `deleteObject` (per `phase-03-videos/TD-02`, `phase-03-videos/TD-08`)
4. Criar `src/storage/storage.module.ts` importando `ConfigModule.forFeature(storageConfig)` e exportando `StorageService`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StorageService` | Integration: real MinIO — multipart create → part PUT via URL assinada → complete → head; abort; presign GET com `Content-Disposition` | `src/storage/storage.service.integration-spec.ts` |
| `StorageModule` | Unit: compilation test | `src/storage/storage.module.spec.ts` |

**Dependencies:** SI-03.1 — MinIO e `storage.config` precisam existir

**Acceptance criteria:**

- Um objeto enviado em 2 partes por URLs assinadas e completado aparece no bucket com o tamanho somado das partes
- URLs assinadas usam o host de `S3_PUBLIC_ENDPOINT`; chamadas servidor↔storage usam `S3_ENDPOINT`
- Abortar um upload multipart remove as partes pendentes
- Uma URL GET assinada com `contentDisposition` devolve `Content-Disposition: attachment; filename="..."`
- Uma URL GET assinada responde `206 Partial Content` para uma requisição com header `Range`

---

### SI-03.3 — Criar entidade Video e gerador de public_id

**Description:** Modela o vídeo com os dois status independentes e o identificador público curto, que todos os endpoints e o worker usam.

**Technical actions:**

1. Criar `src/videos/entities/video.entity.ts` com os campos de `### Data Model → Video` (verbatim), enums `video_processing_status` e `video_publication_status`, relação `ManyToOne` com `Channel` (per `phase-03-videos/TD-10`)
2. Criar a migration da tabela `videos` com os índices: unique `public_id`, `channel_id`, (`processing_status`, `updated_at`) (per `phase-03-videos/TD-09`, `phase-03-videos/TD-11`)
3. Criar `src/videos/public-id.util.ts` — 11 caracteres base62 com `crypto.randomInt` (per `phase-03-videos/TD-09`)
4. Criar `src/videos/videos.module.ts` com `TypeOrmModule.forFeature([Video])`, importando `ChannelsModule`; registrar no `AppModule`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `Video` | Integration: unique `public_id`, defaults (`uploading`/`draft`), FK `channel_id`, nullables | `src/videos/entities/video.entity.integration-spec.ts` |
| `generatePublicId` | Unit: tamanho 11, alfabeto base62 | `src/videos/public-id.util.spec.ts` |
| `VideosModule` | Unit: compilation test | `src/videos/videos.module.spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- Inserir um vídeo sem status grava `processing_status = uploading` e `publication_status = draft`
- Inserir dois vídeos com o mesmo `public_id` viola a constraint unique
- Inserir um vídeo com `channel_id` inexistente viola a FK
- A migration roda e reverte sem erro numa base limpa
- `public_id` gerado sempre casa `^[0-9A-Za-z]{11}$`

---

### SI-03.4 — Endpoint POST /videos (iniciar upload + rascunho)

**Route:** POST /videos
**Test Specs:** see `nestjs-project/specs/videos-create.plan.md`
**Authorization:** Authenticated (per `### Authorization Matrix`)

**Description:** Pré-cadastra o vídeo como rascunho e abre o upload multipart direto para o storage, sem que os bytes passem pela API.

**Technical actions:**

1. Criar `src/videos/dto/create-video.dto.ts` com `filename`, `size_bytes`, `mime_type` e as regras de `### API Contracts → Validation Rules — videos` (`@IsIn(['video/mp4', 'video/webm'])`, máx. 10737418240) (per `phase-03-videos/TD-07` revision 2026-12-22, `phase-02-auth/TD-06`)
2. Criar `src/videos/exceptions/` com `VideoNotFoundException` (404 `VIDEO_NOT_FOUND`), `InvalidUploadStateException` (409 `INVALID_UPLOAD_STATE`), `InvalidUploadPartsException` (400 `INVALID_UPLOAD_PARTS`), `VideoNotReadyException` (409 `VIDEO_NOT_READY`), `UploadSizeMismatchException` (400 `UPLOAD_SIZE_MISMATCH`) estendendo `DomainException` (per `phase-02-auth/TD-07`)
3. Implementar `VideosService.initiateUpload(userId, dto)`: busca o canal do usuário via `ChannelsService` (adicionar `findByUserId` lá, não acessar o repositório de canais direto); `title` = nome do arquivo sem extensão truncado a 100; gera `public_id` com nova tentativa em colisão de unique; chama `StorageService.createMultipartUpload` (key `videos/{public_id}`); grava `multipart_upload_id`; calcula `part_count` com `part_size_bytes = 16777216` (per `phase-03-videos/TD-02`, `phase-03-videos/TD-09`)
4. Importar `StorageModule` no `VideosModule`; criar `src/videos/videos.controller.ts` com `POST /videos` atrás do `JwtAuthGuard`, retornando `201` com o shape de `### API Contracts → POST /videos`
5. Definir `maxWorkers: 1` em `test/jest-e2e.json` (os arquivos e2e de vídeo limpam as mesmas tabelas)
6. Adicionar decorators OpenAPI explícitos (`@ApiOperation`, `@ApiBody`, `@ApiResponse` 201/400/401 com `ApiErrorEnvelope`) e regenerar `openapi.json` (per `openapi-docs-nestjs/TD-01` revision 2026-05-12, `openapi-docs-nestjs/TD-02`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.initiateUpload` | Unit: derivação de título (extensão, truncamento), nova tentativa em colisão de `public_id`, cálculo de `part_count` | `src/videos/videos.service.spec.ts` |
| `VideosService.initiateUpload` | Integration: DB real + MinIO — linha `uploading`/`draft` com `multipart_upload_id` | `src/videos/videos.service.integration-spec.ts` |
| `ChannelsService.findByUserId` | Integration: retorna o canal do usuário / null | `src/channels/channels.service.integration-spec.ts` |

**Dependencies:** SI-03.2 — `StorageService`; SI-03.3 — entidade `Video` e `public_id`

**Acceptance criteria:**

- `POST /videos` com `{ filename: "Minhas férias.mp4", size_bytes: 52428800, mime_type: "video/mp4" }` retorna `201` com `id` de 11 caracteres, `title: "Minhas férias"`, `processing_status: "uploading"`, `publication_status: "draft"`, `part_size_bytes: 16777216`, `part_count: 4`
- `POST /videos` com `mime_type: "video/x-matroska"` retorna `400` e nenhum vídeo é gravado
- `POST /videos` com `size_bytes: 10737418241` retorna `400`
- `POST /videos` sem `Authorization` retorna `401`
- Após `201`, a tabela `videos` tem a linha com `channel_id` do usuário, `original_filename`, `declared_size_bytes` e `declared_mime_type` iguais ao body

---

### SI-03.5 — Endpoint POST /videos/:id/upload/part-urls

**Route:** POST /videos/:id/upload/part-urls
**Test Specs:** see `nestjs-project/specs/videos-upload-part-urls.plan.md`
**Authorization:** Owner (per `### Authorization Matrix`)

**Description:** Entrega ao dono as URLs assinadas de cada parte, para o cliente enviar os bytes direto ao storage.

**Technical actions:**

1. Criar `src/videos/dto/part-urls.dto.ts` (`part_numbers`: 1..100 inteiros ≥ 1)
2. Implementar `VideosService.findOwnedOrFail(userId, publicId)` — `:id` malformado, inexistente ou de outro dono → `VideoNotFoundException` (reusado pelos SIs seguintes) (per `phase-03-videos/TD-08`)
3. Implementar `VideosService.signUploadParts(userId, publicId, partNumbers)`: exige `processing_status = uploading` (senão `InvalidUploadStateException`), valida `part_number ≤ part_count`, chama `StorageService.presignUploadPart` no endpoint público (per `phase-03-videos/TD-02`, `phase-03-videos/TD-04`)
4. Adicionar a rota ao `VideosController` com decorators OpenAPI (`@ApiParam`, `@ApiResponse` 200/400/404/409) e regenerar `openapi.json` (per `openapi-docs-nestjs/TD-01` revision 2026-05-12)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.findOwnedOrFail` / `signUploadParts` | Unit: não-dono → 404, estado ≠ `uploading` → 409, `part_number > part_count` → 400 | `src/videos/videos.service.spec.ts` |

**Dependencies:** SI-03.4 — o vídeo precisa existir em `uploading`

**Acceptance criteria:**

- `POST /videos/:id/upload/part-urls` do dono com `{ part_numbers: [1, 2] }` retorna `200` com 2 entradas `{ part_number, url }` e `expires_in`
- Um `PUT` do corpo da parte na `url` retornada é aceito pelo storage e devolve um `ETag`
- A mesma chamada feita por outro usuário autenticado retorna `404` com `error: "VIDEO_NOT_FOUND"`
- A mesma chamada para um vídeo já em `processing` retorna `409` com `error: "INVALID_UPLOAD_STATE"`
- `part_numbers: [0]` ou um número acima de `part_count` retorna `400`

---

### SI-03.6 — Endpoint POST /videos/:id/upload/complete (+ enfileirar processamento)

**Route:** POST /videos/:id/upload/complete
**Test Specs:** see `nestjs-project/specs/videos-upload-complete.plan.md`
**Authorization:** Owner (per `### Authorization Matrix`)

**Description:** Fecha o upload multipart, passa o vídeo para `processing` e publica o job de processamento na fila.

**Technical actions:**

1. Criar `src/videos/dto/complete-upload.dto.ts` (`parts`: 1..10000 `{ part_number, etag }`, ordem crescente)
2. Registrar a fila `video-processing` no `VideosModule` (`BullModule.registerQueue`) e injetar `@InjectQueue('video-processing')` no `VideosService` (per `phase-03-videos/TD-01`)
3. Implementar `VideosService.completeUpload(userId, publicId, parts)`, idempotente: em `processing`, só republica o job (o `jobId` deduplica) e devolve `202`; em `ready`/`failed` → `InvalidUploadStateException`. Em `uploading`: chama `StorageService.completeMultipartUpload`; se o storage responder `NoSuchUpload` e `headObject` achar o objeto, segue (conclusão anterior que não chegou ao banco); recusa das partes (`InvalidPart`, `InvalidPartOrder`, `EntityTooSmall`, `NoSuchUpload` sem o objeto) → `InvalidUploadPartsException`; qualquer outro erro sobe como 5xx e o vídeo continua em `uploading`. Confere `headObject.size === declared_size_bytes`; se diferir, `deleteObject`, grava `failed` / `SIZE_MISMATCH` e lança `UploadSizeMismatchException`. Grava `processing_status = processing`, `multipart_upload_id = null` e adiciona o job `process-video` com `{ videoId }`, `attempts`, `backoff` exponencial, `removeOnComplete: true` e `jobId = videoId` (per `phase-03-videos/TD-01`, `phase-03-videos/TD-02`, `phase-03-videos/TD-11`)
4. Adicionar a rota ao `VideosController` (`202`) com decorators OpenAPI (`@ApiResponse` 202/400/404/409) e regenerar `openapi.json` (per `openapi-docs-nestjs/TD-01` revision 2026-05-12)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.completeUpload` | Unit: `ready`/`failed` → 409, `processing` republica, `NoSuchUpload` com objeto presente segue, tamanho divergente → `failed`, erro de validação de parte do storage (`InvalidPart`, `InvalidPartOrder`, `EntityTooSmall`) → `INVALID_UPLOAD_PARTS`, outro erro do storage sobe e o vídeo continua `uploading`, job enfileirado só depois do update | `src/videos/videos.service.spec.ts` |
| `VideosService.completeUpload` | Integration: DB + MinIO + Redis reais — objeto completo, linha em `processing`, job na fila | `src/videos/videos.service.integration-spec.ts` |
| `VideosModule` (fila registrada) | Unit: compilation test | `src/videos/videos.module.spec.ts` |

**Dependencies:** SI-03.5 — partes enviadas pelas URLs assinadas; SI-03.1 — BullMQ root

**Acceptance criteria:**

- `POST /videos/:id/upload/complete` do dono com todas as partes e ETags retorna `202` com `processing_status: "processing"`
- Após `202`, o objeto `videos/{public_id}` existe no bucket e a fila `video-processing` tem um job com `{ videoId }` do vídeo
- `parts` com um ETag errado retorna `400` com `error: "INVALID_UPLOAD_PARTS"` e o vídeo continua em `uploading`
- Repetir a chamada com o vídeo ainda em `processing` retorna `202` e não cria segundo job; em `ready` ou `failed` retorna `409` com `error: "INVALID_UPLOAD_STATE"`
- Um objeto final com tamanho diferente de `size_bytes` retorna `400` com `error: "UPLOAD_SIZE_MISMATCH"`, o objeto é removido e o vídeo fica `failed`
- Se o publish do job falhar após o storage concluir, repetir a chamada leva o vídeo a `processing` com job na fila
- A chamada feita por outro usuário retorna `404` com `error: "VIDEO_NOT_FOUND"`

---

### SI-03.7 — Endpoint DELETE /videos/:id/upload (abortar upload)

**Route:** DELETE /videos/:id/upload
**Test Specs:** see `nestjs-project/specs/videos-upload-abort.plan.md`
**Authorization:** Owner (per `### Authorization Matrix`)

**Description:** Permite ao dono desistir de um upload em andamento, liberando as partes no storage e apagando o rascunho.

**Technical actions:**

1. Implementar `VideosService.abortUpload(userId, publicId)`: exige `uploading`; chama `StorageService.abortMultipartUpload` e depois remove a linha do vídeo (per `phase-03-videos/TD-02`, `phase-03-videos/TD-11`)
2. Adicionar `DELETE /videos/:id/upload` (`204`) ao `VideosController` com decorators OpenAPI (`@ApiResponse` 204/404/409) e regenerar `openapi.json` (per `openapi-docs-nestjs/TD-01` revision 2026-05-12)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.abortUpload` | Unit: estado ≠ `uploading` → 409; storage chamado antes do delete | `src/videos/videos.service.spec.ts` |

**Dependencies:** SI-03.4 — o vídeo precisa existir em `uploading`

**Acceptance criteria:**

- `DELETE /videos/:id/upload` do dono num vídeo `uploading` retorna `204` e a linha do vídeo deixa de existir na tabela `videos`
- Depois do `204`, o upload multipart não aparece mais em `ListMultipartUploads` do bucket
- A chamada num vídeo em `processing` retorna `409` com `error: "INVALID_UPLOAD_STATE"`
- A chamada feita por outro usuário retorna `404` com `error: "VIDEO_NOT_FOUND"`

---

### SI-03.8 — Worker de processamento (ffprobe + thumbnail)

**Description:** Cria o worker separado, do mesmo codebase, que consome a fila, valida o formato real, extrai os metadados e gera a thumbnail, levando o vídeo a `ready` ou `failed`.

**Technical actions:**

1. Criar `src/worker.ts` + `src/worker/worker.module.ts` (sem HTTP; importa config, TypeORM, `StorageModule`, entidade `Video` e a fila) instalar `ffmpeg`/`ffprobe` no `Dockerfile.dev` (imagem usada pelo `nestjs-api`, onde os testes rodam, e pelo worker) e adicionar o serviço `video-worker` ao `compose.yaml` (per `phase-03-videos/TD-05`, `phase-03-videos/TD-06`)
2. Criar `src/worker/ffmpeg.service.ts` — `probe(url)` via `spawn('ffprobe', ['-print_format', 'json', '-show_format', '-show_streams', url])` e `extractFrame(url, atSeconds)` via `spawn('ffmpeg', …)` gerando JPEG de 1280px de largura, lendo direto de uma URL GET assinada **interna** (HTTP Range, sem cópia de 10 GB) (per `phase-03-videos/TD-06`)
3. Implementar a checagem de allowlist sobre o resultado do ffprobe: MP4 (H.264 + AAC) ou WebM (VP8/VP9 + Opus/Vorbis); fora dela → `failure_reason = UNSUPPORTED_FORMAT` + `UnrecoverableError` (sem retry); sem remux (per `phase-03-videos/TD-07` revision 2026-12-22, `phase-03-videos/TD-11`)
4. Criar `src/worker/video.processor.ts` (`@Processor('video-processing')`, `WorkerHost`): ignora vídeo já `ready` (idempotente) → probe → allowlist → grava `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec`, `container`, `bitrate`, `size_bytes` → frame em `min(10% da duração, 10s)` (frame 0 se < 1s) → `putObject` em `thumbnails/{public_id}.jpg` → `thumbnail_key` + `processing_status = ready` (per `phase-03-videos/TD-06`, `phase-03-videos/TD-10`)
5. No handler de falha final (tentativas esgotadas), gravar `processing_status = failed` e `failure_reason` (`PROBE_FAILED` ou `THUMBNAIL_FAILED`) (per `phase-03-videos/TD-11`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `FfmpegService` | Integration: ffprobe/ffmpeg reais sobre fixtures pequenos (MP4 H.264/AAC, WebM VP9/Opus, MKV) servidos por URL assinada do MinIO | `src/worker/ffmpeg.service.integration-spec.ts` |
| `VideoProcessor` | Unit: allowlist (aceita/rejeita), `UnrecoverableError` para formato, posição do frame (10%, teto 10s, < 1s → 0), no-op em `ready`, falha final → `failed` | `src/worker/video.processor.spec.ts` |
| `VideoProcessor` | Integration: DB + MinIO reais — vídeo vai de `processing` a `ready` com metadados e thumbnail | `src/worker/video.processor.integration-spec.ts` |
| `WorkerModule` | Unit: compilation test | `src/worker/worker.module.spec.ts` |

**Dependencies:** SI-03.6 — jobs na fila e vídeos em `processing`; SI-03.2 — `StorageService`; SI-03.3 — entidade `Video`

**Acceptance criteria:**

- Com `docker compose up -d`, o serviço `video-worker` fica `running` sem expor porta HTTP
- `docker compose exec nestjs-api ffprobe -version` responde
- Um MP4 H.264/AAC completado via SI-03.6 termina em `processing_status = ready` com `duration_seconds`, `width`, `height`, `video_codec = h264`, `audio_codec = aac`, `container`, `bitrate`, `size_bytes` preenchidos
- O mesmo processamento grava um JPEG de 1280px de largura em `thumbnails/{public_id}.jpg` e preenche `thumbnail_key`
- Um arquivo declarado `video/mp4` cujo conteúdo é MKV/HEVC termina em `failed` com `failure_reason = UNSUPPORTED_FORMAT`, sem novas tentativas
- Um objeto ilegível termina em `failed` com `failure_reason = PROBE_FAILED` depois de esgotar as tentativas configuradas
- Reprocessar o job de um vídeo `ready` não altera a linha nem a thumbnail

---

### SI-03.9 — Endpoint GET /videos/:id (status e metadados)

**Route:** GET /videos/:id
**Test Specs:** see `nestjs-project/specs/videos-get.plan.md`
**Authorization:** Owner (per `### Authorization Matrix`)

**Description:** Deixa o dono acompanhar o ciclo de vida do vídeo (upload, processamento, pronto ou falha) e ver os metadados extraídos.

**Technical actions:**

1. Criar `src/videos/dto/video-response.dto.ts` com os campos de `### API Contracts → GET /videos/:id` (verbatim; `id` = `public_id`; `id` interno, `storage_key`, `multipart_upload_id` e `thumbnail_key` nunca são expostos)
2. Adicionar `GET /videos/:id` ao `VideosController` usando `VideosService.findOwnedOrFail`, com decorators OpenAPI (`@ApiResponse` 200/404) e regenerar `openapi.json` (per `phase-03-videos/TD-08`, `openapi-docs-nestjs/TD-01` revision 2026-05-12)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoResponseDto` mapping | Unit: campos internos omitidos; `id` = `public_id` | `src/videos/dto/video-response.dto.spec.ts` |

**Dependencies:** SI-03.5 — `findOwnedOrFail`

**Acceptance criteria:**

- `GET /videos/:id` do dono retorna `200` com `processing_status` e `publication_status` atuais e os campos de metadados (`null` antes de `ready`)
- A resposta não contém `storage_key`, `multipart_upload_id`, `thumbnail_key` nem o uuid interno
- `GET /videos/:id` feito por outro usuário, ou com um id inexistente ou malformado, retorna `404` com `error: "VIDEO_NOT_FOUND"`
- `GET /videos/:id` sem `Authorization` retorna `401`

---

### SI-03.10 — Endpoints GET /videos/:id/stream-url e /download-url

**Route:** GET /videos/:id/stream-url, GET /videos/:id/download-url
**Test Specs:** see `nestjs-project/specs/videos-playback-urls.plan.md`
**Authorization:** Owner (per `### Authorization Matrix`)

**Description:** Emite URLs assinadas de vida curta para o dono assistir por streaming (HTTP Range sobre o original) ou baixar o arquivo, com os bytes indo direto do storage ao cliente.

**Technical actions:**

1. Implementar `VideosService.getStreamUrl(userId, publicId)` e `getDownloadUrl(userId, publicId)`: exigem `processing_status = ready` (senão `VideoNotReadyException`); chamam `StorageService.presignGet` no endpoint público com `expiresIn = S3_URL_TTL_SECONDS`, o download com `contentDisposition: attachment; filename="<fallback ASCII sem aspas, barras ou controles>"; filename*=UTF-8''<nome percent-encoded>` (RFC 6266); retornam `{ url, expires_at }` (per `phase-03-videos/TD-07`, `phase-03-videos/TD-08`, `phase-03-videos/TD-03`)
2. Adicionar as duas rotas ao `VideosController` com decorators OpenAPI (`@ApiResponse` 200/404/409) e regenerar `openapi.json` (per `openapi-docs-nestjs/TD-01` revision 2026-05-12)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.getStreamUrl` / `getDownloadUrl` | Unit: estado ≠ `ready` → 409; `contentDisposition` só no download, com nome contendo aspas e acentos; `expires_at` coerente com o TTL | `src/videos/videos.service.spec.ts` |

**Dependencies:** SI-03.5 — `findOwnedOrFail`; SI-03.8 — vídeos chegam a `ready`

**Acceptance criteria:**

- `GET /videos/:id/stream-url` do dono num vídeo `ready` retorna `200` com `url` e `expires_at`; um `GET` na `url` com `Range: bytes=0-1023` retorna `206 Partial Content` com 1024 bytes
- `GET /videos/:id/download-url` do dono retorna uma `url` cujo `GET` devolve `Content-Disposition: attachment` com o `original_filename` em `filename*` e um fallback ASCII em `filename`
- As duas rotas num vídeo `processing` ou `failed` retornam `409` com `error: "VIDEO_NOT_READY"`
- As duas rotas feitas por outro usuário retornam `404` com `error: "VIDEO_NOT_FOUND"`
- Uma `url` usada depois de `expires_at` é recusada pelo storage

---

### SI-03.11 — Varredura de estados travados

**Description:** Fecha o ciclo de falhas: uploads abandonados viram `failed`, processamentos sem job são republicados e os de job falho viram `failed`.

**Technical actions:**

1. Registrar no worker um job repetível `sweep-stuck-videos` na fila `video-processing` (per `phase-03-videos/TD-11`)
2. Implementar `src/worker/stuck-videos.sweeper.ts`: `uploading` com `updated_at` além da janela de upload → `abortMultipartUpload` + `failed` / `UPLOAD_ABANDONED`; `processing` além da janela de processamento → sem job na fila, republica; job no failed set, `failed` / `PROCESSING_TIMEOUT`; job ativo ou aguardando, não mexe. Updates condicionados ao status atual (per `phase-03-videos/TD-11`)
3. Adicionar as duas janelas como chaves validadas em `queue.config.ts` + Joi. A de upload tem default e mínimo de 24h (`updated_at` não muda enquanto as partes sobem); os testes antedatam `updated_at` em vez de encurtar a janela

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StuckVideosSweeper` | Integration: DB + MinIO + Redis reais — `uploading` antigo vira `failed`; `processing` sem job é republicado, com job falho vira `failed`; recentes e `ready` ficam intactos | `src/worker/stuck-videos.sweeper.integration-spec.ts` |

**Dependencies:** SI-03.8 — worker e fila; SI-03.2 — `abortMultipartUpload`

**Acceptance criteria:**

- Um vídeo em `uploading` com `updated_at` além da janela passa a `failed` com `failure_reason = UPLOAD_ABANDONED`, e o upload multipart dele deixa de existir no bucket
- Um vídeo em `processing` além da janela e sem job volta a ter job na fila; com job falho, passa a `failed` com `failure_reason = PROCESSING_TIMEOUT`
- Vídeos dentro da janela, ou já em `ready`/`failed`, não mudam
- Rodar a varredura duas vezes seguidas produz o mesmo estado final

---

### SI-03.12 — Prova ponta a ponta (e2e)

**Description:** Exercita o fluxo real da fase pela API, com MinIO, Redis e worker de verdade, sem mocks.

**Technical actions:**

1. Criar `test/videos.e2e-spec.ts`: sobe o `AppModule` e o `WorkerModule` no mesmo processo, com `QUEUE_PREFIX` de teste (per `phase-03-videos/TD-05`)
2. Gerar com `ffmpeg` uma fixture MP4 H.264/AAC maior que 16 MiB (2 partes), em diretório temporário
3. Percorrer: `POST /videos` → `part-urls` → `PUT` das partes → `complete` → polling de `GET /videos/:id` até `ready` → `stream-url` com `Range` → `download-url`
4. Cobrir um teste de validação por endpoint com DTO e o caminho de arquivo inválido até `failed`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosController` + worker | E2E: upload multipart real até download | `test/videos.e2e-spec.ts` |

**Dependencies:** SI-03.10 — URLs de stream e download; SI-03.8 — worker

**Acceptance criteria:**

- O fluxo completo termina em `ready`, com `duration_seconds` e `thumbnail_key` gravados
- O `GET` com `Range: bytes=0-1023` na `stream-url` retorna `206`
- O download devolve os mesmos bytes enviados
- Um arquivo inválido termina em `failed`
- `npm run test:e2e` passa com a stack do Compose no ar

---

### SI-03.13 (amendment of SI-03.8) — Worker exige container real igual ao declared_mime_type

**Description:** Fecha a brecha em que um arquivo declarado com um tipo e enviado em outro container (ex.: WebM declarado `video/mp4`) chegava a `ready` e seria servido com o Content-Type errado.

**Technical actions:**

1. No `VideoProcessor`, depois do ffprobe e da checagem de allowlist, comparar o container detectado com `declared_mime_type` (`video/mp4` ↔ mp4, `video/webm` ↔ webm). Divergência → `failure_reason = UNSUPPORTED_FORMAT` + `UnrecoverableError` (sem retry); sem reescrever o Content-Type do objeto (per `phase-03-videos/TD-07` revision 2026-12-23, `phase-03-videos/TD-11`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoProcessor` | Unit: container compatível segue; WebM declarado `video/mp4` e MP4 declarado `video/webm` → `UNSUPPORTED_FORMAT` com `UnrecoverableError` | `src/worker/video.processor.spec.ts` |
| `VideoProcessor` | Integration: DB + MinIO reais — fixture WebM VP9/Opus gravada como `video/mp4` termina em `failed` | `src/worker/video.processor.integration-spec.ts` |

**Dependencies:** SI-03.8 — `VideoProcessor` e allowlist

**Acceptance criteria:**

- Um WebM VP9/Opus válido, declarado `video/mp4`, termina em `failed` com `failure_reason = UNSUPPORTED_FORMAT`, sem novas tentativas
- Um MP4 H.264/AAC declarado `video/mp4` continua chegando a `ready`
- Um WebM declarado `video/webm` continua chegando a `ready`

---

### SI-03.14 (amendment of SI-03.6) — completeUpload com transição condicional e releitura quando não afeta linhas

**Route:** POST /videos/:id/upload/complete
**Test Specs:** see `nestjs-project/specs/videos-upload-complete-concurrency.plan.md`
**Authorization:** Owner (per `### Authorization Matrix`)

**Description:** Fecha a race entre `completeUpload` e `abortUpload`/sweeper sem apagar o objeto vivo quando um retry do cliente chega depois de outra chamada já ter feito a transição.

**Technical actions:**

1. Trocar os updates do `completeUpload` (`uploading → processing` e `uploading → failed` / `SIZE_MISMATCH`) por updates condicionais com filtro `{ id, processing_status: UPLOADING }`; no caminho de sucesso, limpar `failure_reason` (per `phase-03-videos/TD-10` revision 2026-12-23)
2. Quando o update condicional afetar 0 linhas, reler o vídeo e decidir pelo estado atual (per `phase-03-videos/TD-10` revision 2026-12-23, segunda entrada):
   - linha ausente (abort) ou `failed` (sweeper) → `deleteObject` do objeto completado e `InvalidUploadStateException`;
   - `processing` → não apaga nada; republica o job (`jobId = videoId` deduplica) e responde `202`;
   - `ready` → não apaga nada e lança `InvalidUploadStateException`.
3. O job só é publicado depois de um update que afetou a linha, ou no ramo `processing` da releitura (per `phase-03-videos/TD-01`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.completeUpload` | Unit: `affected === 0` com linha ausente / `failed` → delete + 409; com `processing` → sem delete, job republicado, 202; com `ready` → sem delete, 409; sucesso limpa `failure_reason` | `src/videos/videos.service.spec.ts` |
| `VideosService.completeUpload` | Integration: DB + MinIO + Redis reais — abort concorrente remove a linha entre o complete do storage e o update → objeto apagado e 409; duas chamadas concorrentes → um único job e objeto preservado | `src/videos/videos.service.integration-spec.ts` |

**Dependencies:** SI-03.6 — `completeUpload`; SI-03.7 — `abortUpload`; SI-03.11 — sweeper

**Acceptance criteria:**

- Se o vídeo é abortado (linha removida) entre a conclusão no storage e o update, a chamada retorna `409` com `error: "INVALID_UPLOAD_STATE"` e `videos/{public_id}` deixa de existir no bucket
- Se o sweeper levou o vídeo a `failed` nesse intervalo, a chamada retorna `409` e o objeto é apagado
- Duas chamadas concorrentes de `complete` do mesmo vídeo terminam com o vídeo em `processing`, um único job na fila, ambas com `202`, e o objeto preservado
- Um `complete` repetido sobre um vídeo `ready` retorna `409` e o objeto continua no bucket
- Um vídeo que conclui com sucesso fica com `failure_reason = null`

---

### SI-03.15 (amendment of SI-03.8 + SI-03.11) — Falha terminal apaga objeto e thumbnail

**Description:** Evita que vídeos em `failed` deixem até 10 GiB órfãos no bucket sem nenhuma rotina que os limpe.

**Technical actions:**

1. Em toda transição para `failed` no worker (`UNSUPPORTED_FORMAT`, `PROBE_FAILED`, `THUMBNAIL_FAILED`), apagar `videos/<public_id>` e `thumbnails/<public_id>.jpg` se existirem, depois do update de status (per `phase-03-videos/TD-11` revision 2026-12-23, item 1)
2. No sweeper, ao levar a `failed` (`UPLOAD_ABANDONED` com objeto já completo, `PROCESSING_TIMEOUT`), apagar o objeto e a thumbnail se existirem; `UPLOAD_ABANDONED` sem objeto continua só com `abortMultipartUpload` (per `phase-03-videos/TD-11` revision 2026-12-23, item 1)
3. A limpeza tolera objeto ausente (idempotente) e não reverte o status se o delete falhar; o erro é logado
4. No worker e no sweeper, só apagar quando o update condicional para `failed` tiver `affected > 0`. Com `affected === 0` outra chamada já mudou o status (ex.: `completeUpload` levou o vídeo a `processing`) e o objeto está vivo

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoProcessor` | Unit: cada motivo de `failed` dispara a limpeza do objeto e da thumbnail; delete falhando não reverte o status; update com `affected === 0` não apaga nada | `src/worker/video.processor.spec.ts` |
| `VideoProcessor` | Integration: DB + MinIO reais — `UNSUPPORTED_FORMAT` deixa o bucket sem `videos/{public_id}` | `src/worker/video.processor.integration-spec.ts` |
| `StuckVideosSweeper` | Integration: DB + MinIO + Redis reais — `PROCESSING_TIMEOUT` e `UPLOAD_ABANDONED` com objeto completo apagam o objeto; vídeo que sai de `uploading` / `processing` antes do update da varredura mantém o objeto | `src/worker/stuck-videos.sweeper.integration-spec.ts` |

**Dependencies:** SI-03.8 — worker; SI-03.11 — sweeper; SI-03.2 — `deleteObject`

**Acceptance criteria:**

- Um vídeo que termina em `failed` por `UNSUPPORTED_FORMAT`, `PROBE_FAILED` ou `THUMBNAIL_FAILED` não tem mais `videos/{public_id}` nem `thumbnails/{public_id}.jpg` no bucket
- Um vídeo levado a `failed` pelo sweeper (`PROCESSING_TIMEOUT`, ou `UPLOAD_ABANDONED` com objeto completo) não tem mais o objeto no bucket
- Repetir a limpeza sobre um vídeo já limpo não gera erro
- Se o status muda entre a leitura e o update para `failed`, nem o worker nem o sweeper apagam o objeto

---

### SI-03.16 (amendment of SI-03.4) — initiateUpload aborta o multipart quando falha depois de criá-lo

**Description:** Evita uploads multipart órfãos no storage quando `initiateUpload` falha depois de `createMultipartUpload`.

**Technical actions:**

1. No `catch` do `VideosService.initiateUpload`, se `multipart_upload_id` já foi definido, chamar `StorageService.abortMultipartUpload`. A limpeza fica num try/catch próprio: o erro da limpeza é logado e o erro original é sempre relançado (per `phase-03-videos/TD-11` revision 2026-12-23, item 2)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.initiateUpload` | Unit: falha depois de `createMultipartUpload` chama `abortMultipartUpload` e relança o erro original; falha no abort não mascara o erro original; falha antes do multipart não chama abort | `src/videos/videos.service.spec.ts` |

**Dependencies:** SI-03.4 — `initiateUpload`; SI-03.2 — `abortMultipartUpload`

**Acceptance criteria:**

- Se o save do vídeo falha depois de `createMultipartUpload`, o upload multipart não aparece mais em `ListMultipartUploads` e o erro original chega ao chamador
- Se o próprio `abortMultipartUpload` falha, o chamador recebe o erro original, não o da limpeza

---

### SI-03.17 (amendment of SI-03.11) — Sweeper pagina por keyset até esgotar

**Description:** Impede que registros que o sweeper pula (job ainda pendente, abort falhando) monopolizem o lote e travem a varredura dos demais.

**Technical actions:**

1. Na `StuckVideosSweeper`, paginar cada consulta por keyset sobre `(updated_at, id)` até esgotar os candidatos, avançando o cursor também sobre os registros pulados (per `phase-03-videos/TD-11` revision 2026-12-23, item 3)
2. Manter o índice (`processing_status`, `updated_at`) e acrescentar `id` como desempate na ordenação

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StuckVideosSweeper` | Integration: DB + MinIO + Redis reais — com mais registros pulados que o tamanho do lote, os demais candidatos do mesmo status ainda são processados na mesma execução | `src/worker/stuck-videos.sweeper.integration-spec.ts` |

**Dependencies:** SI-03.11 — sweeper

**Acceptance criteria:**

- Com lote de tamanho N, N vídeos `processing` antigos com job pendente e um `processing` mais novo (também além da janela) sem job, uma execução da varredura republica o job desse último
- Rodar a varredura duas vezes seguidas continua produzindo o mesmo estado final

---

### SI-03.18 (amendment of SI-03.2 + SI-03.5) — URLs de parte assinam o tamanho exato de cada parte

**Route:** POST /videos/:id/upload/part-urls
**Test Specs:** see `nestjs-project/specs/videos-upload-part-size.plan.md`
**Authorization:** Owner (per `### Authorization Matrix`)

**Description:** Faz o storage recusar uma parte com tamanho diferente do esperado, para que o limite de 10 GiB valha já no envio das partes, e não só no `/upload/complete`.

**Technical actions:**

1. Em `StorageService.presignUploadPart`, receber o tamanho da parte e assinar `ContentLength` no `UploadPartCommand`, com `content-length` entre os headers assinados (`X-Amz-SignedHeaders`) (per `phase-03-videos/TD-02` revision 2026-12-23, `phase-03-videos/TD-03`)
2. Em `VideosService.signUploadParts`, calcular o tamanho de cada parte: `UPLOAD_PART_SIZE_BYTES` nas partes cheias e `declared_size_bytes - (part_count - 1) * UPLOAD_PART_SIZE_BYTES` na última (per `phase-03-videos/TD-02` revision 2026-12-23)
3. Na descrição OpenAPI da rota, avisar que cada parte precisa ser enviada com o tamanho exato e regenerar `openapi.json` (per `openapi-docs-nestjs/TD-01` revision 2026-05-12)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.signUploadParts` | Unit: parte cheia recebe `UPLOAD_PART_SIZE_BYTES`; a última recebe o resto; arquivo com uma parte só recebe `declared_size_bytes`; tamanho múltiplo exato de 16 MiB dá última parte cheia | `src/videos/videos.service.spec.ts` |
| `StorageService.presignUploadPart` | Integration: MinIO real — `PUT` com o tamanho assinado devolve `ETag`; `PUT` com tamanho maior ou menor recebe `403` | `src/storage/storage.service.integration-spec.ts` |

**Dependencies:** SI-03.2 — `presignUploadPart`; SI-03.5 — `signUploadParts`

**Acceptance criteria:**

- A URL de cada parte contém `content-length` em `X-Amz-SignedHeaders`
- Um `PUT` de 16 MiB numa URL de parte cheia é aceito e devolve um `ETag`
- Um `PUT` de 16 MiB + 1 byte na mesma URL recebe `403` do storage
- Para `size_bytes: 52428800` (4 partes), a URL da parte 4 aceita exatamente 2 MiB (2097152 bytes) e recusa 16 MiB

---

### SI-03.19 (amendment of SI-03.4) — filename rejeita caracteres de controle e conta code points

**Route:** POST /videos
**Test Specs:** see `nestjs-project/specs/videos-create-filename.plan.md`
**Authorization:** Authenticated (per `### Authorization Matrix`)

**Description:** Troca o 500 do insert por um 400 de validação para nomes de arquivo que o Postgres recusa.

**Technical actions:**

1. Em `CreateVideoDto.filename`, rejeitar caracteres de controle (`\p{Cc}`, inclusive `\u0000`) e medir o tamanho em code points (`Array.from(filename).length`, 1..255) com um validador próprio no lugar do `@Length`. A resposta é o `400` de validação (per `phase-03-videos/TD-02` revision 2026-12-23, `phase-02-auth/TD-06`, `phase-02-auth/TD-07`)
2. Atualizar a descrição OpenAPI do campo `filename` e regenerar `openapi.json` (per `openapi-docs-nestjs/TD-01` revision 2026-05-12)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| Validador de `filename` | Unit: aceita nome com acentos e emoji; recusa `\u0000` e outros `\p{Cc}`; 255 code points passa e 256 falha, inclusive com U+FE0F | `src/videos/dto/create-video.dto.spec.ts` |
| `POST /videos` (DTO) | E2E: um caso de validação ligado ao endpoint (`filename` com `\u0000` → `400`) | `test/videos-create-filename.e2e-spec.ts` |

**Dependencies:** SI-03.4 — `CreateVideoDto` e `POST /videos`

**Acceptance criteria:**

- `POST /videos` com `filename: "a\u0000.mp4"` retorna `400` e nenhum vídeo é gravado
- `POST /videos` com um nome de 200 letras + 200 caracteres U+FE0F retorna `400` e nenhum vídeo é gravado
- `POST /videos` com um nome de exatamente 255 code points retorna `201`
- `POST /videos` com `{ filename: "Minhas férias.mp4", ... }` continua retornando `201` com `title: "Minhas férias"`

---

### SI-03.20 (amendment of SI-03.7) — abortUpload apaga também o objeto completo

**Route:** DELETE /videos/:id/upload
**Test Specs:** see `nestjs-project/specs/videos-upload-abort-orphan-object.plan.md`
**Authorization:** Owner (per `### Authorization Matrix`)

**Description:** Impede que um `complete` que falhou antes do update no banco deixe um objeto de até 10 GiB no bucket sem nenhuma linha apontando para ele.

**Technical actions:**

1. Em `VideosService.abortUpload`, depois de `abortMultipartUpload`, com sucesso ou com `NoSuchUpload`, rodar sempre numa mesma transação, nesta ordem: o delete condicional da linha (`processing_status = uploading`) e `StorageService.deleteObject` na `storage_key`. Se `affected === 0`, lançar `InvalidUploadStateException` (409) sem chamar o `deleteObject`; se `deleteObject` falhar, a transação é desfeita e o erro sobe, deixando a linha para nova tentativa. Não usar `headObject`: o `DeleteObject` é idempotente (per `phase-03-videos/TD-11` revision 2026-12-23, `phase-03-videos/TD-10` revisions 2026-12-23)
2. Qualquer outro erro do `abortMultipartUpload` sobe antes da transação e a linha fica. A limpeza não depende de `NoSuchUpload`, porque o MinIO responde sucesso ao abort de um upload já concluído

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService.abortUpload` | Unit: abort com sucesso ou `NoSuchUpload` + `affected === 1` → delete da linha e depois `deleteObject`, na mesma transação; `affected === 0` → 409 sem `deleteObject`; `deleteObject` falhando → a transação rejeita com o erro; outro erro do abort → sem transação | `src/videos/videos.service.spec.ts` |
| `VideosService.abortUpload` | Integration: DB + MinIO reais — multipart já concluído no storage com a linha ainda `uploading` → depois do abort, nem a linha nem `videos/{public_id}` existem | `src/videos/videos.service.integration-spec.ts` |

**Dependencies:** SI-03.7 — `abortUpload`; SI-03.14 — `completeUpload` condicional (a corrida com o abort depende dele); SI-03.2 — `deleteObject`

**Acceptance criteria:**

- Com o multipart concluído no storage e a linha em `uploading`, `DELETE /videos/:id/upload` retorna `204`, a linha deixa de existir e `videos/{public_id}` não está mais no bucket
- Se `deleteObject` falhar nesse caminho, a chamada retorna erro e a linha continua em `uploading`
- Se outra chamada passou o vídeo para `processing` antes do delete, o abort retorna `409` com `error: "INVALID_UPLOAD_STATE"` e o objeto continua no bucket

---

## Technical Specifications

### Data Model

> Identifiers marked † are not fixed by any TD Recommendation in context.md — they are plan-build proposals; rename only via `/decide` on the governing TD.

#### Video

| Field | Type | Constraints |
|-------|------|-------------|
| id | uuid | PK, generated (internal key; never exposed in URLs) |
| public_id † | varchar(11) | unique, not null — random 11-char base62 (per phase-03-videos/TD-09); exposed as the video's URL id |
| channel_id | uuid | FK → `channels.id`, not null — the uploader's channel (AMB-1) |
| title | varchar(100) † | not null — original file name without extension, truncated to 100 chars (AMB-1) |
| description | text | nullable — null at pre-registration (AMB-1) |
| original_filename | varchar(255) | not null (AMB-1) |
| declared_size_bytes | bigint | not null — 1..10737418240 (10 GiB) (AMB-1) |
| declared_mime_type | varchar(50) | not null — one of `video/mp4`, `video/webm` (per phase-03-videos/TD-07 revision 2026-12-22) |
| processing_status † | enum `video_processing_status` † (`uploading`, `processing`, `ready`, `failed`) | not null, default `uploading` (per phase-03-videos/TD-10) |
| publication_status † | enum `video_publication_status` † (`draft`) | not null, default `draft` — Phase 04 adds `published` without migrating Phase 03 states (per phase-03-videos/TD-10) |
| storage_key † | varchar(255) | not null — `videos/{public_id}` † |
| multipart_upload_id † | varchar(255) | nullable — S3 `UploadId` while `uploading`; null after complete/abort (per phase-03-videos/TD-02) |
| thumbnail_key | varchar(255) | nullable — `thumbnails/{videoId}.jpg` once generated (AMB-3) |
| duration_seconds | numeric(12,3) | nullable until `ready` (AMB-2) |
| width | integer | nullable (AMB-2) |
| height | integer | nullable (AMB-2) |
| video_codec | varchar(50) | nullable (AMB-2) |
| audio_codec | varchar(50) | nullable — videos without audio stay null (AMB-2) |
| container | varchar(50) | nullable (AMB-2) |
| bitrate | bigint | nullable — bps (AMB-2) |
| size_bytes | bigint | nullable — real object size in storage (AMB-2) |
| failure_reason † | varchar(100) | nullable — set when `processing_status = failed` (per phase-03-videos/TD-11) |
| created_at | timestamptz | default now() |
| updated_at | timestamptz | default now(), on update |

**Relations:** `Channel` has many `Video` (one-to-many, `videos.channel_id`)
**Indexes:** unique on `public_id`; index on `channel_id`; index on (`processing_status`, `updated_at`) for the stuck-state sweep (per phase-03-videos/TD-11)

#### Storage objects (bucket layout)

| Key pattern | Content | Lifecycle |
|-------------|---------|-----------|
| `videos/{public_id}` † | original upload, served as-is via HTTP Range (per phase-03-videos/TD-07) | kept; deleted when the video ends `failed` or the upload is aborted |
| `thumbnails/{videoId}.jpg` (`{videoId}` = `public_id`) | JPEG, 1280px wide, aspect preserved, frame at 10% of duration capped at 10s; frame 0 when duration < 1s (AMB-3) | kept; deleted when the video ends `failed` |
| incomplete multipart parts | — | MinIO: `stale_uploads_expiry` 24h; S3 (produção): lifecycle `AbortIncompleteMultipartUpload` (per phase-03-videos/TD-11) |

### API Contracts

All endpoints require `Authorization: Bearer <access_token>` (inherited JWT guard, phase-02-auth/TD-02 Note + TD-09 Note). `:id` is the video's `public_id`. Error responses use the inherited envelope `{ statusCode, error, message }` (per phase-02-auth/TD-07). Every endpoint carries explicit OpenAPI decorators (`@ApiOperation`, `@ApiResponse` per status, `@ApiParam`, `@ApiBody`) and the exported `openapi.json` is regenerated (per openapi-docs-nestjs/TD-01 revision 2026-05-12 + TD-02).

#### POST /videos (SI-03.4)

**Request headers:**
- Content-Type: application/json

**Request body:**
- filename: string, required — 1..255 Unicode code points, without control characters
- size_bytes: integer, required — 1..10737418240 (10 GiB)
- mime_type: string, required — one of `video/mp4`, `video/webm` (per phase-03-videos/TD-07 revision 2026-12-22)

**Response 201:**
- id: string — `public_id` (11-char base62, per phase-03-videos/TD-09)
- title: string
- processing_status: `"uploading"`
- publication_status: `"draft"`
- part_size_bytes: integer — 16777216 (16 MiB, per phase-03-videos/TD-02)
- part_count: integer — `ceil(size_bytes / part_size_bytes)`

**Error responses:**
- 400 validation error: missing/invalid fields, `mime_type` outside the allowlist, or `size_bytes` above 10 GiB
- 401 Unauthorized: missing/invalid access token (Nest default `UnauthorizedException` from `JwtAuthGuard`, applies to every endpoint below)

---

#### POST /videos/:id/upload/part-urls (SI-03.5)

**Request headers:**
- Content-Type: application/json

**Request body:**
- part_numbers: integer[], required — 1..100 entries, each 1..`part_count`

**Response 200:**
- parts: `{ part_number: integer, url: string }[]` — presigned `UploadPart` URLs on the browser-facing endpoint `S3_PUBLIC_ENDPOINT` (per phase-03-videos/TD-02 + TD-04); each URL signs the exact size of its part
- expires_in: integer — seconds

**Error responses:**
- 400 validation error: invalid `part_numbers`
- 404 VIDEO_NOT_FOUND: unknown id or caller is not the owner
- 409 INVALID_UPLOAD_STATE: `processing_status` is not `uploading`

---

#### POST /videos/:id/upload/complete (SI-03.6)

**Request headers:**
- Content-Type: application/json

**Request body:**
- parts: `{ part_number: integer, etag: string }[]`, required — 1..10000 entries, ascending `part_number`

**Response 202:**
- id: string
- processing_status: `"processing"`

**Error responses:**
- 400 validation error: invalid `parts`
- 400 INVALID_UPLOAD_PARTS: storage rejected the parts in `CompleteMultipartUpload` (`InvalidPart`, `InvalidPartOrder`, `EntityTooSmall`, or `NoSuchUpload` with no object). Any other storage failure is a 5xx and the video stays `uploading`
- 404 VIDEO_NOT_FOUND: unknown id or caller is not the owner
- 400 UPLOAD_SIZE_MISMATCH: stored object size differs from `declared_size_bytes`
- 409 INVALID_UPLOAD_STATE: `processing_status` is `ready` or `failed` (a repeat while `processing` answers 202)

---

#### DELETE /videos/:id/upload (SI-03.7)

**Response 204:** No content. Aborts the multipart upload, deletes the draft video and deletes the object, if an earlier completion had already written it.

**Error responses:**
- 404 VIDEO_NOT_FOUND: unknown id or caller is not the owner
- 409 INVALID_UPLOAD_STATE: `processing_status` is not `uploading`

---

#### GET /videos/:id (SI-03.9)

**Response 200:**
- id, title, description, processing_status, publication_status, failure_reason, duration_seconds, width, height, video_codec, audio_codec, container, bitrate, size_bytes, created_at, updated_at (Data Model field names, verbatim; `id` = `public_id`)

**Error responses:**
- 404 VIDEO_NOT_FOUND: unknown id or caller is not the owner

---

#### GET /videos/:id/stream-url (SI-03.10)

**Response 200:**
- url: string — short-lived presigned GET on `S3_PUBLIC_ENDPOINT`; storage answers `Range` requests with `206 Partial Content` (per phase-03-videos/TD-07 + TD-08)
- expires_at: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: unknown id or caller is not the owner
- 409 VIDEO_NOT_READY: `processing_status` is not `ready`

---

#### GET /videos/:id/download-url (SI-03.10)

**Response 200:**
- url: string — short-lived presigned GET with `ResponseContentDisposition: attachment; filename="<ascii fallback>"; filename*=UTF-8''<encoded original_filename>` (per phase-03-videos/TD-03 + TD-08)
- expires_at: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: unknown id or caller is not the owner
- 409 VIDEO_NOT_READY: `processing_status` is not `ready`

---

#### Validation Rules — videos

- `filename`: required, string, 1..255 Unicode code points, without control characters
- `size_bytes`: required, integer, min 1, max 10737418240
- `mime_type`: required, `@IsIn(['video/mp4', 'video/webm'])` (per phase-03-videos/TD-07 revision 2026-12-22)
- `part_numbers`: required, array of 1..100 integers ≥ 1 (upper bound `part_count` checked in the service)
- `parts`: required, array of 1..10000 `{ part_number ≥ 1, etag non-empty }`
- `:id`: 11-char base62 (`^[0-9A-Za-z]{11}$`); malformed ids answer 404 VIDEO_NOT_FOUND

### Authorization Matrix

| Endpoint | Anonymous | Authenticated | Owner |
|----------|-----------|---------------|-------|
| POST /videos | ✗ | ✓ | — |
| POST /videos/:id/upload/part-urls | ✗ | ✗ (404) | ✓ |
| POST /videos/:id/upload/complete | ✗ | ✗ (404) | ✓ |
| DELETE /videos/:id/upload | ✗ | ✗ (404) | ✓ |
| GET /videos/:id | ✗ | ✗ (404) | ✓ |
| GET /videos/:id/stream-url | ✗ | ✗ (404) | ✓ |
| GET /videos/:id/download-url | ✗ | ✗ (404) | ✓ |

Owner = the video's `channel_id` belongs to the caller. Non-owners get 404 VIDEO_NOT_FOUND (not 403), so unlisted ids are not confirmed to exist. Owner-only stays enforced in the API while bytes flow client↔storage directly (per phase-03-videos/TD-08); Phase 04 visibility widens read access.

### Error Catalog

| errorCode | HTTP | Trigger |
|-----------|------|---------|
| VIDEO_NOT_FOUND | 404 | Unknown/malformed `public_id`, or caller does not own the video |
| INVALID_UPLOAD_STATE | 409 | Part-URL / abort on a video not `uploading`; complete on a `ready` or `failed` video |
| UPLOAD_SIZE_MISMATCH | 400 | Completed object size differs from `declared_size_bytes` |
| INVALID_UPLOAD_PARTS | 400 | Storage rejects the parts in `CompleteMultipartUpload` (`InvalidPart`, `InvalidPartOrder`, `EntityTooSmall`, `NoSuchUpload` without the object) |
| VIDEO_NOT_READY | 409 | Stream/download URL requested before `processing_status = ready` |

Worker-side `failure_reason` values (persisted on the video, not HTTP — per phase-03-videos/TD-11):

| failure_reason † | Retry? | Trigger |
|------------------|--------|---------|
| UNSUPPORTED_FORMAT | no (`UnrecoverableError`) | ffprobe shows a container/codec outside the allowlist: MP4 (H.264 + AAC) or WebM (VP8/VP9 + Opus/Vorbis) (per phase-03-videos/TD-07 revision 2026-12-22) |
| PROBE_FAILED | yes, then final | ffprobe cannot read the object |
| THUMBNAIL_FAILED | yes, then final | ffmpeg cannot extract the frame or upload the JPEG |
| PROCESSING_TIMEOUT | — | stuck-state sweep found a `processing` video whose job is in the failed set |
| UPLOAD_ABANDONED | — | stuck-state sweep moved an `uploading` video to `failed` and aborted its multipart upload |
| SIZE_MISMATCH | — | completion found an object whose size differs from the declared one |

### Events/Messages

#### video-processing (BullMQ queue) † — job `process-video` †

**Payload:**

```json
{ "videoId": "uuid" }
```

**Producer:** `VideosService.completeUpload` in the API (per phase-03-videos/TD-01)
**Consumer:** `VideoProcessor` (`WorkerHost`) in the separate worker entrypoint/service built from the same codebase (per phase-03-videos/TD-01 + TD-05)
**Trigger:** after `CompleteMultipartUpload` succeeds and the video flips to `processing`; re-published by a repeated complete call or by the sweep (`removeOnComplete: true`, `jobId = videoId`)
**Delivery semantics:** at-least-once — `attempts` + exponential `backoff`; `UnrecoverableError` skips retries for format rejections; failed jobs stay in the failed set (per phase-03-videos/TD-01 + TD-11). The processor is idempotent (re-running on a `ready` video is a no-op).

**Processing steps (per phase-03-videos/TD-06):** presign an internal GET (`S3_ENDPOINT`) → `ffprobe` over HTTP Range → allowlist check → persist metadata (AMB-2) → `ffmpeg` extracts one frame → upload `thumbnails/{videoId}.jpg` → `processing_status = ready`. No full 10 GB copy, no remux (per phase-03-videos/TD-07 revision 2026-12-22).

#### Stuck-state sweep † (repeatable job)

**Payload:** none
**Producer:** BullMQ repeatable job scheduler (per phase-03-videos/TD-11)
**Consumer:** worker
**Trigger:** periodic; `uploading` videos older than the upload window (min. 24h) → `failed` (`UPLOAD_ABANDONED`, multipart aborted); `processing` videos older than the processing window → re-published when no job exists, `failed` (`PROCESSING_TIMEOUT`) when the job is in the failed set; the object and thumbnail of a video marked `failed` are deleted
**Delivery semantics:** at-least-once; idempotent (status-guarded updates)

---

## Dependency Map

```
SI-03.1 (root — MinIO, Redis, config, BullMQ root)
└── SI-03.2 — depends on SI-03.1 (storage service needs MinIO + storage.config)
    └── SI-03.4 — depends on SI-03.2 + SI-03.3 (initiate needs storage + Video entity)
        ├── SI-03.5 — depends on SI-03.4 (part URLs need a video in `uploading`)
        │   ├── SI-03.6 — depends on SI-03.5 + SI-03.1 (complete needs uploaded parts + BullMQ root)
        │   │   └── SI-03.8 — depends on SI-03.6 + SI-03.2 + SI-03.3 (worker consumes the jobs)
        │   │       ├── SI-03.10 — depends on SI-03.8 + SI-03.5 (URLs only for `ready` videos)
        │   │       └── SI-03.11 — depends on SI-03.8 + SI-03.2 (sweep runs in the worker)
        │   └── SI-03.9 — depends on SI-03.5 (reuses findOwnedOrFail)
        └── SI-03.7 — depends on SI-03.4 (abort needs a video in `uploading`)
SI-03.12 — depends on SI-03.10 + SI-03.8 (end-to-end proof)
SI-03.3 (root, independent — Video entity + public_id)

Emendas da review 1 (todas sobre SIs concluídos; executar em ordem, pois compartilham arquivos):
SI-03.13 — depends on SI-03.8
SI-03.14 — depends on SI-03.6 + SI-03.7 + SI-03.11
SI-03.15 — depends on SI-03.8 + SI-03.11 + SI-03.2
SI-03.16 — depends on SI-03.4 + SI-03.2
SI-03.17 — depends on SI-03.11

Emendas da review 2 (todas sobre SIs concluídos; executar em ordem, pois compartilham arquivos):
SI-03.18 — depends on SI-03.2 + SI-03.5
SI-03.19 — depends on SI-03.4
SI-03.20 — depends on SI-03.7 + SI-03.14 + SI-03.2
```

---

## Deliverables

- [ ] SI-03.1 — Infra: MinIO, Redis e configuração de storage/fila
- [ ] SI-03.2 — Criar StorageModule (AWS SDK v3)
- [ ] SI-03.3 — Criar entidade Video e gerador de public_id
- [ ] SI-03.4 — Endpoint POST /videos (iniciar upload + rascunho)
- [ ] SI-03.5 — Endpoint POST /videos/:id/upload/part-urls
- [ ] SI-03.6 — Endpoint POST /videos/:id/upload/complete (+ enfileirar processamento)
- [ ] SI-03.7 — Endpoint DELETE /videos/:id/upload (abortar upload)
- [ ] SI-03.8 — Worker de processamento (ffprobe + thumbnail)
- [ ] SI-03.9 — Endpoint GET /videos/:id (status e metadados)
- [ ] SI-03.10 — Endpoints GET /videos/:id/stream-url e /download-url
- [ ] SI-03.11 — Varredura de estados travados
- [ ] SI-03.12 — Prova ponta a ponta (e2e)
- [ ] SI-03.13 — Worker exige container real igual ao declared_mime_type
- [ ] SI-03.14 — completeUpload com transição condicional
- [ ] SI-03.15 — Falha terminal apaga objeto e thumbnail
- [ ] SI-03.16 — initiateUpload aborta o multipart quando falha
- [ ] SI-03.17 — Sweeper pagina por keyset até esgotar
- [ ] SI-03.18 — URLs de parte assinam o tamanho exato de cada parte
- [ ] SI-03.19 — filename rejeita caracteres de controle e conta code points
- [ ] SI-03.20 — abortUpload apaga também o objeto completo

**Full test suites:**

- [ ] Backend unit + integration tests pass (`cd nestjs-project && docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E tests pass (`cd nestjs-project && docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type/compilation checks pass (`cd nestjs-project && docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Lint passes (`cd nestjs-project && docker compose exec nestjs-api npm run lint`)
