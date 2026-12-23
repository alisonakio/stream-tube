# phase-03-videos — Progress

**Status:** completed
**SIs:** 20/20 completed

### SI-03.1 — Infra: MinIO, Redis e configuração de storage/fila
- **Status:** completed
- **Tests:** 15 passing
- **Observations:**
  - Imagem do MinIO: Chainguard `cgr.dev/chainguard/minio` fixada por digest. O mesmo binário traz `mc`, então o healthcheck (`mc ready local`) e o one-shot `minio-init` usam a mesma imagem, sem precisar de uma imagem separada de client.
  - As credenciais do MinIO vêm de `S3_ACCESS_KEY`/`S3_SECRET_KEY` por interpolação do Compose a partir do `.env`. `docker compose up` falha com mensagem explícita se faltarem.
  - O `.env` local (fora do git) recebeu as novas chaves com os mesmos valores de dev do `.env.example`.
  - AC "inicia e conecta ao Redis": a API sobe com o BullModule configurado, mas ainda não abre conexão no Redis, porque o BullMQ só conecta quando uma fila é registrada. A conexão real passa a existir no SI-03.6 (`registerQueue`).
  - `ts-node src/main` falha com `Cannot find module './metadata.js'` (metadata do plugin do Swagger). Isso já existia antes deste SI; o boot foi validado com `node dist/main` após o build.
  - `npm audit` reportou vulnerabilidades após o install (não investigado, fora de escopo).
  - Revisão 3 (2026-12-23): `S3_URL_TTL_SECONDS` passa a ter máximo de 604800 s (7 dias), o limite do SigV4, validado no Joi. O worker não usa mais essa variável (ver SI-03.8).

### SI-03.2 — Criar StorageModule (AWS SDK v3)
- **Status:** completed
- **Tests:** 8 passing
- **Observations:**
  - Versão instalada: `@aws-sdk/client-s3` e `@aws-sdk/s3-request-presigner` `^3.1196.0`. Com `requestChecksumCalculation: 'WHEN_REQUIRED'`, as URLs de `UploadPart` assinadas saem sem `x-amz-checksum`/`x-amz-sdk-checksum-algorithm`, e o PUT real no MinIO funciona (confirmado no teste de integração, como pedia o library-refs). `responseChecksumValidation` também ficou em `WHEN_REQUIRED`.
  - Dentro do container, `S3_PUBLIC_ENDPOINT` (`localhost:9000`) aponta para o próprio container. O teste de integração abre a conexão TCP em `S3_ENDPOINT` (`minio:9000`) mas manda `Host: localhost:9000`, os mesmos bytes que o browser enviaria. Assim valida a assinatura feita para o host público sem expor o MinIO de outra forma.
  - `headObject` retorna `null` para objeto inexistente (`NotFound`), em vez de lançar erro. O tratamento de erros de domínio (ex.: `INVALID_UPLOAD_PARTS` quando o storage rejeita o complete) fica para os SIs de endpoint; o service só propaga os erros do SDK.
  - `completeMultipartUpload` ordena as partes por `partNumber` antes de enviar, porque o S3 exige ordem crescente.
  - O StorageModule ainda não foi importado em nenhum módulo de domínio. Isso fica para o SI-03.4, que é o primeiro consumidor.
  - A referência `references/external-systems.md` do testing-guide ainda descreve storage em filesystem local. Ela está desatualizada em relação ao TD-03/TD-04 (MinIO real) e precisa ser corrigida numa tarefa separada.
  - `tsc --noEmit` e `eslint src/storage` passaram limpos. `npm install` voltou a apontar vulnerabilidades no `npm audit` (não investigado, fora de escopo).

### SI-03.3 — Criar entidade Video e gerador de public_id
- **Status:** completed
- **Tests:** 9 passing (2 unit `public-id.util`, 1 compilação `VideosModule`, 6 integração `Video`). Também passaram `migrations.integration-spec.ts` (2) e as 10 suítes existentes ajustadas: 74 testes no total
- **Observations:**
  - A regra `.claude/rules/nestjs-entities.md` pede os dois lados da relação. Por isso o `Channel` ganhou `@OneToMany videos`, além do `ManyToOne` previsto no plano.
  - Como o `Channel` passou a referenciar o `Video`, toda suíte que monta um DataSource de teste precisa incluir o `Video` em `ALL_ENTITIES`; sem isso o TypeORM falha ao montar a metadata. As 10 suítes existentes que declaram essa lista foram ajustadas. Centralizar essa lista num helper de teste fica como tarefa separada.
  - `cleanAllTables` (`src/test/create-test-data-source.ts`) agora apaga `videos` antes de `channels`, por causa da FK.
  - A migration `1797980945189-CreateVideos` foi gerada pelo CLI do TypeORM (`migration:generate`), conforme a regra, e formatada com o Prettier. Ela cria os tipos enum nomeados `video_processing_status` e `video_publication_status`, o unique em `public_id`, os índices `channel_id` e (`processing_status`, `updated_at`) e a FK para `channels` com o padrão `NO ACTION`. Ainda não foi aplicada na base de dev (`migration:run`).
  - `migrations.integration-spec.ts` agora espera 3 migrations e 5 tabelas. O teste de revert passou a cobrir a última migration (`videos` + enums) em vez das tabelas de token.
  - As colunas `bigint` e `numeric` (`declared_size_bytes`, `bitrate`, `size_bytes`, `duration_seconds`) são tipadas como `string`, porque é assim que o driver `pg` as devolve sem perder precisão. Os SIs que consomem esses campos (SI-03.4 e SI-03.8) precisam converter.
  - `created_at`/`updated_at` usam `timestamptz`, conforme o Data Model; as entidades antigas usam `timestamp`.
  - O ESLint tem 1 warning em `auth.service.integration-spec.ts:469` (`no-unsafe-argument`). Ele já existia antes deste SI.

### SI-03.4 — Endpoint POST /videos (iniciar upload + rascunho)
- **Status:** completed
- **Tests:** 29 passing (15 unit `videos.service.spec`, 4 integração `videos.service`, 5 integração `channels.service` incluindo 2 de `findByUserId`, 1 compilação `VideosModule`, 4 e2e `videos-create`)
- **Observations:**
  - Ordem do `initiateUpload`: grava o rascunho primeiro (com nova tentativa em colisão de `public_id`, até 5 vezes) e só depois abre o multipart, porque a key `videos/{public_id}` depende do id final. Se o storage falhar, a linha é apagada (compensação) e o erro sobe. Assim não fica vídeo `uploading` sem `multipart_upload_id`.
  - Usuário sem canal lança `Error` genérico (vira 500). O Error Catalog não tem código para isso e todo usuário ganha canal no registro, então é tratado como invariante quebrada, não como erro de domínio.
  - O título é truncado por code point (`Array.from`), não por unidade UTF-16, para não partir emoji/caracteres fora do BMP no limite de 100.
  - Criei `src/common/database/pg-errors.ts` (`isPgUniqueViolationOnColumn`). O `ChannelsService` tem uma cópia privada da mesma função. Trocar a cópia pelo helper comum fica como tarefa separada.
  - Constantes do domínio em `src/videos/videos.constants.ts` (allowlist de MIME, 10 GiB, 16 MiB, limites de título e nome de arquivo).
  - Resposta documentada com um DTO de resposta (`InitiateUploadResponseDto`, com `@ApiProperty`), em vez de schema inline.
  - `videos.module.spec.ts` passou a importar `ConfigModule.forRoot()`, porque o `StorageModule` agora faz parte do `VideosModule`.
  - `openapi.json` regenerado: `/videos` POST tem 201/400/401 e `security: access-token`. Mas o schema de `CreateVideoDto` saiu vazio (`properties: {}`). Isso já acontecia com todos os DTOs de request (o `RegisterDto` também está vazio no arquivo commitado): o `openapi:export` roda via `ts-node`, sem o plugin do Swagger, e `src/metadata.ts` é um stub. Corrigir o pipeline de export fica como tarefa separada.
  - Os testes que abrem multipart no MinIO fazem abort no final, para não deixar upload órfão no bucket.
  - `test/jest-e2e.json` ganhou `maxWorkers: 1`.

### SI-03.5 — Endpoint POST /videos/:id/upload/part-urls
- **Status:** completed
- **Tests:** 33 passing (29 unit `videos.service.spec`, dos quais 14 novos de `findOwnedOrFail`/`signUploadParts`; 4 e2e `videos-upload-part-urls`)
- **Observations:**
  - `part_number` acima de `part_count` lança `PartNumberOutOfRangeException` (400). O Error Catalog não tem código próprio para isso, então ela usa `error: "VALIDATION_ERROR"`, o mesmo do `ValidationPipe`. A diferença é que `message` sai como string (vindo do `DomainExceptionFilter`), e não como array.
  - `expires_in` das URLs de parte é 3600 s (`UPLOAD_PART_URL_EXPIRES_IN_SECONDS`). O plano não fixa esse valor; 3600 é o do exemplo do library-refs.
  - `findOwnedOrFail` valida o formato do `:id` (`PUBLIC_ID_PATTERN`) antes de consultar e busca por `public_id` + `channel.user_id` numa única query. Malformado, inexistente e de outro dono caem no mesmo `VideoNotFoundException`.
  - Vídeo em `uploading` sem `multipart_upload_id` lança `Error` genérico (500), tratado como invariante quebrada, como no SI-03.4.
  - Todos os `part_numbers` são validados contra `part_count` antes de assinar qualquer URL. As URLs são assinadas em paralelo (`Promise.all`), porque o presign é local e não faz I/O de rede.
  - O e2e tem a própria cópia do helper que faz PUT na URL pública via `S3_ENDPOINT` com header `Host`. É o mesmo do `storage.service.integration-spec.ts`, que fica privado nesse arquivo. Extrair um helper de teste compartilhado fica como tarefa separada (o SI-03.12 também vai precisar dele).
  - `openapi.json` regenerado: a rota tem 200/400/401/404/409, `security: access-token` e o parâmetro `id`. O schema `PartUrlsDto` saiu vazio, pelo mesmo problema do export já registrado no SI-03.4 (os DTOs de resposta com `@ApiProperty` saem completos).
  - `tsc --noEmit` e o ESLint nos arquivos alterados passaram limpos.

### SI-03.6 — Endpoint POST /videos/:id/upload/complete (+ enfileirar processamento)
- **Status:** completed
- **Tests:** 59 passing (44 unit `videos.service.spec` + `storage.errors.spec`, dos quais 15 novos de `completeUpload` e 3 de `isNoSuchUploadError`; 2 compilação `VideosModule`; 6 integração `videos.service`, dos quais 2 novos de `completeUpload`; 7 e2e `videos-upload-complete`)
- **Observations:**
  - Instalei `ioredis@^5.11.1`. No `bullmq` 6.x ele é peer opcional, e o SI-03.1 não o instalou. Sem ele, qualquer `registerQueue` quebra ao montar o módulo, com "BullMQ could not load the optional 'ioredis' package". Essa foi a única falha da primeira execução; depois da instalação, tudo passou. O `npm audit` voltou a apontar vulnerabilidades (não investigado, fora de escopo).
  - Opções do job: `attempts: 3` e `backoff` exponencial começando em 1000 ms (`PROCESS_VIDEO_JOB_ATTEMPTS`, `PROCESS_VIDEO_JOB_BACKOFF_MS`). O plano não fixa esses números; usei os do exemplo do library-refs.
  - `NoSuchUpload` é detectado pelo `error.name`, num helper novo em `src/storage/storage.errors.ts`. O motivo é que o SDK não mapeia esse código para a classe `NoSuchUpload` em todo comando. Assim o `VideosService` não depende de tipos do SDK.
  - Qualquer outro erro do `completeMultipartUpload` (inclusive falha de rede) vira `INVALID_UPLOAD_PARTS` (400), como o plano define. O erro original só vai para o log (`warn`, com o `name` do erro).
  - Se o `headObject` não achar o objeto depois de um complete bem-sucedido, lança `Error` genérico (500), tratado como invariante quebrada, como nos SIs anteriores.
  - `failure_reason` ganhou o enum `VideoFailureReason`, só com `SIZE_MISMATCH` por enquanto. A coluna continua `varchar`, então não precisou de migration. Os outros valores entram nos SIs que os usam (03.8, 03.11).
  - A ordem crescente de `parts` é validada no DTO, com um `ValidatorConstraint` próprio (estritamente crescente, sem repetição). O e2e ganhou um 7º teste (`parts-fora-de-ordem-retornam-400`) como teste de wiring do `ValidationPipe`, conforme o testing-guide. Ele não está no spec.
  - Os testes usam prefixos de fila próprios: `test-videos-integration` na integração e `test-e2e` no e2e (via `process.env.QUEUE_PREFIX`, definido no topo do arquivo antes de o `AppModule` montar a config). Os dois fazem `obliterate` da fila antes de cada teste.
  - Extraí o helper de PUT assinado para `src/test/signed-put.ts` (`putSignedUrl`), usado pela integração e pelo novo e2e. As cópias privadas em `storage.service.integration-spec.ts` e `videos-upload-part-urls.e2e-spec.ts` continuam lá; migrá-las para o helper fica como tarefa separada.
  - Como o `VideosModule` agora registra a fila, qualquer teste que o monte precisa de `BullModule.forRoot` e do Redis no ar (`videos.module.spec`, a integração do `videos.service` e todos os e2e que sobem o `AppModule`).
  - `openapi.json` regenerado: a rota tem 202/400/401/404/409 e `security: access-token`. O schema de `CompleteUploadDto` saiu vazio, pelo problema de export já registrado no SI-03.4 (o `CompleteUploadResponseDto`, com `@ApiProperty`, saiu completo).
  - `tsc --noEmit` e o ESLint nos arquivos alterados passaram limpos. A suíte completa não foi rodada (fica para a verificação final da fase).
  - Revisão 3 (2026-12-23): só `InvalidPart`, `InvalidPartOrder`, `EntityTooSmall` e `NoSuchUpload` sem o objeto viram `INVALID_UPLOAD_PARTS` (400). Qualquer outro erro do storage sobe como 5xx e o vídeo continua em `uploading`. O log traz nome, código, status HTTP e mensagem. Isto substitui a observação acima de que qualquer erro do `completeMultipartUpload` virava 400.

### SI-03.7 — Endpoint DELETE /videos/:id/upload (abortar upload)
- **Status:** completed
- **Tests:** 54 passing (51 unit `videos.service.spec`, dos quais 10 novos de `abortUpload`; 3 e2e `videos-upload-abort`)
- **Observations:**
  - Se o storage responder `NoSuchUpload` no abort, o rascunho é apagado mesmo assim. Isso cobre o caso em que um abort anterior chegou ao storage mas não ao banco. Qualquer outro erro do storage sobe e a linha fica, para nova tentativa ou para a varredura (SI-03.11). O plano não trata esse caso; reaproveitei o `isNoSuchUploadError` do SI-03.6.
  - O delete é condicionado a `processing_status = uploading` (revisão): um `complete` concorrente não tem a linha apagada, o abort responde 409.
  - A ordem storage → delete é a do plano e está coberta no teste unitário (`invocationCallOrder`).
  - Vídeo em `uploading` sem `multipart_upload_id` lança `Error` genérico (500), tratado como invariante quebrada, como nos SIs anteriores.
  - O e2e confere `ListMultipartUploads` com um `S3Client` próprio, montado a partir do `storageConfig()` (mesmo padrão do `storage.service.integration-spec.ts`), porque o `StorageService` não expõe listagem.
  - `openapi.json` regenerado: `DELETE /videos/{id}/upload` com 204/401/404/409 e `security: access-token` (+62 linhas). O plano pedia 204/404/409; o 401 entrou porque a regra de controllers exige documentar todo erro previsível e a rota é autenticada.
  - `tsc --noEmit` e o ESLint nos arquivos alterados passaram limpos. A suíte completa não foi rodada (fica para a verificação final da fase).

### SI-03.8 — Worker de processamento (ffprobe + thumbnail)
- **Status:** completed
- **Tests:** 44 passing (32 unit `video.processor.spec`; 6 integração `ffmpeg.service`; 5 integração `video.processor`; 1 compilação `WorkerModule`)
- **Observations:**
  - Revisão: ffprobe/ffmpeg rodam com `-format_whitelist mov,matroska,jpeg_pipe`, para que uma playlist enviada (HLS etc.) não faça o worker buscar URLs internas. Contrapartida: formatos fora dessa lista (ex.: AVI) terminam `failed` com `PROBE_FAILED` após as tentativas, não `UNSUPPORTED_FORMAT`.
  - `Dockerfile.dev` ganhou `ffmpeg` (Debian 12: ffmpeg/ffprobe 5.1.9 com libx264, libx265, libvpx-vp9 e libopus). A imagem foi reconstruída e o `nestjs-api` recriado; `docker compose exec nestjs-api ffprobe -version` responde.
  - O serviço `video-worker` usa a mesma imagem e o mesmo volume do `nestjs-api` e roda `npm run start:worker` (`ts-node src/worker.ts`). Não usa `nest start --watch` porque o `deleteOutDir` do `nest-cli.json` apagaria o `dist/` compartilhado com a API. Também entrou `start:worker:prod` (`node dist/worker`). Validado: o serviço fica `running`, sem portas, e aparece no Redis como cliente `bull:<video-processing>`. Não tem hot-reload; depois de mudar código do worker, é preciso `docker compose restart video-worker`.
  - O worker não usa `autoLoadEntities`. Ele lista `entities: [Video, Channel, User]` porque o `Video` referencia `Channel`, que referencia `User`. Com só `forFeature([Video])`, o TypeORM falharia ao montar a metadata. As factories de TypeORM e BullMQ do `WorkerModule` repetem as do `AppModule`; extrair um helper comum fica como tarefa separada.
  - Allowlist (`src/worker/video-format.ts`): o ffprobe devolve o mesmo demuxer para uma família de formatos (`mov,mp4,…` e `matroska,webm`). Por isso o MP4 é separado do QuickTime pelo `major_brand` (`qt` é rejeitado) e o WebM é reconhecido pelos codecs. Um Matroska com VP8/VP9 + Opus/Vorbis é aceito como `webm`. Vídeo sem áudio é aceito (`audio_codec = null`). Vídeo sem stream de vídeo é rejeitado.
  - O container real não é comparado com o `declared_mime_type`. Um WebM válido declarado como `video/mp4` vira `ready` com `container = webm`. O plano não pede essa checagem; fica para decidir quando as URLs de stream (SI-03.10) definirem o `Content-Type`.
  - Falha final (`@OnWorkerEvent('failed')`): conta como última tentativa quando `attemptsMade >= opts.attempts`, porque o BullMQ incrementa `attemptsMade` antes de emitir o evento (conferido no código do BullMQ via context7). `ThumbnailFailedError` vira `THUMBNAIL_FAILED`; `ProbeFailedError` e qualquer outro erro inesperado (DB, presign) viram `PROBE_FAILED`. `UnrecoverableError` é ignorado no handler porque o `UNSUPPORTED_FORMAT` já foi gravado antes do throw. Se gravar a falha der erro, o handler só loga, sem relançar (contexto de evento); o vídeo fica em `processing` para a varredura do SI-03.11.
  - Todas as escritas do processor são condicionadas a `processing_status = processing`. Vídeo inexistente ou fora de `processing` vira no-op (cobre o AC de reprocessar um `ready`).
  - Duração desconhecida (`N/A`) grava `duration_seconds = null` e usa o frame 0. `bitrate` e `size_bytes` vêm do `format` do ffprobe (no MinIO, o `size` bate com o tamanho do objeto, conferido no teste).
  - O ffprobe/ffmpeg rodam com timeout (60 s / 120 s, `SIGKILL`). Esses valores não estão no plano.
  - Os fixtures de teste (MP4 H.264/AAC, WebM VP9/Opus, MKV HEVC/AAC; 320x240, 2 s) são gerados pelo ffmpeg em tempo de teste (`src/test/video-fixtures.ts`), então nenhum binário entra no git. As integrações chamam `processor.process()`/`onFailed()` direto, sem subir um worker BullMQ. O ciclo real fila → worker fica para o e2e do SI-03.12.
  - `VideoFailureReason` ganhou `UNSUPPORTED_FORMAT`, `PROBE_FAILED` e `THUMBNAIL_FAILED` (coluna `varchar`, sem migration).
  - `tsc --noEmit` e o ESLint nos arquivos alterados passaram limpos. A suíte completa não foi rodada (fica para a verificação final da fase).
  - Revisão 3 (2026-12-23): o worker assina a URL interna de ffprobe/ffmpeg com `WORKER_PRESIGN_TTL_SECONDS` (900 s, em `worker.constants.ts`) e deixou de injetar o `storageConfig`.

### SI-03.9 — Endpoint GET /videos/:id (status e metadados)
- **Status:** completed
- **Tests:** 8 passing (5 unit `video-response.dto.spec`; 3 e2e `videos-get`)
- **Observations:**
  - O mapeamento entidade → resposta fica em `VideoResponseDto.fromEntity`, e o controller só encadeia `findOwnedOrFail` + `fromEntity`. Não foi criado método novo no `VideosService`.
  - `duration_seconds`, `bitrate` e `size_bytes` saem como `number` na resposta: o `pg` devolve `numeric`/`bigint` como string, e a conversão é feita no DTO. O plano lista só os nomes dos campos, sem os tipos. Como o teto é 10 GiB, os valores ficam bem abaixo de `Number.MAX_SAFE_INTEGER`.
  - `openapi.json` regenerado: `GET /videos/{id}` tem 200/401/404 e `security: access-token`. O schema `VideoResponseDto` saiu completo, com os 16 campos, porque é um DTO de resposta com `@ApiProperty`. O 401 entrou pela regra de controllers, como no SI-03.7.
  - Os nomes dos testes unitários usam `it('should ...')`, conforme `.claude/rules/nestjs-testing.md`.
  - A ferramenta `TaskCreate` não estava disponível nesta sessão. O acompanhamento ficou só no progress file.
  - `tsc --noEmit` e o ESLint nos arquivos alterados passaram limpos. A suíte completa não foi rodada (fica para a verificação final da fase).

### SI-03.10 — Endpoints GET /videos/:id/stream-url e /download-url
- **Status:** completed
- **Tests:** 81 passing (68 unit `videos.service.spec`, dos quais 17 novos de `getStreamUrl`/`getDownloadUrl`/`buildAttachmentDisposition`; 2 compilação `VideosModule`; 6 integração `videos.service`; 5 e2e `videos-playback-urls`). `videos-get.e2e-spec` (3) e `swagger.e2e-spec` (6) também passaram
- **Observations:**
  - O TTL vem de `storageConfig.urlTtlSeconds` (`S3_URL_TTL_SECONDS`), injetado no `VideosService`. O `VideosModule` passou a importar `ConfigModule.forFeature(storageConfig)`; sem isso o `videos.module.spec` (que usa `ConfigModule.forRoot()` sem `load`) não resolve o token.
  - `expires_at` é calculado antes de assinar (`Date.now() + TTL`), para nunca passar da validade real da URL.
  - `Content-Disposition` montado em `buildAttachmentDisposition` (exportada de `videos.service.ts`, no mesmo padrão de `deriveTitle`). Fallback ASCII: NFKD sem marcas combinantes, sem aspas e barras invertidas, `/`, controles e não-ASCII viram `_`; vazio vira `video`. `filename*` usa `encodeURIComponent` e também codifica `' ( ) *`, que o RFC 5987 deixa fora de `attr-char`. Ex.: `Minhas "férias".mp4` → `filename="Minhas ferias.mp4"; filename*=UTF-8''Minhas%20%22f%C3%A9rias%22.mp4`.
  - A rota de stream não sobrescreve `Content-Type`: o MinIO devolve o tipo gravado no objeto. A pendência do SI-03.8 (container real vs `declared_mime_type`) continua em aberto.
  - Resposta documentada com `PlaybackUrlResponseDto` (`@ApiProperty`). As duas rotas têm 200/401/404/409 no `openapi.json` (regenerado, +157 linhas). O 401 entrou pela regra de controllers, como nos SIs anteriores.
  - Novo helper `src/test/signed-get.ts` (`getSignedUrl`), irmão do `signed-put.ts`: GET em URL assinada para o host público, conectando em `S3_ENDPOINT` com header `Host`. Devolve status, headers e corpo.
  - E2E: o objeto é gravado direto no MinIO (`putObject`) e a linha vai para `ready` sem worker; o multipart aberto pelo `POST /videos` é abortado no setup. O teste de expiração sobe uma segunda app com `overrideProvider(storageConfig.KEY)` (TTL 1 s) e espera `expires_at` + 1,5 s, porque a assinatura tem granularidade de segundo. O storage responde `403`.
  - Durante a execução, 1 falha no unitário: o fixture `buildVideo` não tinha `original_filename`. Corrigido no fixture (1 tentativa).
  - Não consultei o context7: o SI só reaproveita `StorageService.presignGet` (já existente, com `ResponseContentDisposition`) e APIs do Nest já usadas no projeto.
  - `tsc --noEmit` e o ESLint nos arquivos alterados passaram limpos. A suíte completa não foi rodada (fica para a verificação final da fase).

### SI-03.11 — Varredura de estados travados
- **Status:** completed
- **Tests:** 137 passing (6 integração novos `stuck-videos.sweeper`; 2 unit novos em `video.processor.spec` para o roteamento; 3 novos em `env.validation` para as janelas; demais suítes afetadas — `video.processor` unit/integração, `worker.module`, `videos.service` unit/integração — também passaram)
- **Observations:**
  - O `@Processor(video-processing)` consome todos os jobs da fila, então o job `sweep-stuck-videos` cai no `VideoProcessor`. Ele passou a receber `StuckVideosSweeper` e despacha por `job.name`. O `onFailed` ignora o job de varredura: sem isso, `markFailed(undefined)` montaria um `UPDATE` com `id` indefinido. Os specs do SI-03.8 (`video.processor.spec` e `.integration-spec`) ganharam o provider do sweeper como mock.
  - O agendamento usa `upsertJobScheduler` (API de job schedulers do BullMQ 6, conferida no context7) em `onApplicationBootstrap` do próprio sweeper: a cada 15 min (`SWEEP_INTERVAL_MS`), lote de 100 vídeos por status (`SWEEP_BATCH_SIZE`), mantendo 10 jobs concluídos/falhos. Esses valores não estão no plano.
  - Envs novas: `VIDEO_UPLOAD_WINDOW_HOURS` (default e mínimo 24) e `VIDEO_PROCESSING_WINDOW_MINUTES` (default 60, mínimo 15, para cobrir as 3 tentativas com timeouts de 60 s + 120 s). O plano não fixa os nomes nem a janela de processamento. Entraram no `.env.example`; não precisam ir para o `.env` porque têm default.
  - As opções do job `process-video` foram extraídas para `PROCESS_VIDEO_JOB_OPTIONS` (`videos.constants.ts`), que o `VideosService.enqueueProcessing` e o sweeper usam. Antes elas ficavam inline no service.
  - Job de processamento em `completed` com o vídeo ainda em `processing` é removido antes de republicar; sem isso, o `jobId` igual engoliria o novo `add`. Abort de multipart que falha com erro diferente de `NoSuchUpload` deixa o vídeo em `uploading` para a próxima varredura.
  - Teste do job falho: um `Worker` manual (`autorun: false`, `getNextJob` + `moveToFailed`) põe o job no failed set, sem processor real.
  - Aviso do pg (`client.query()` concorrente, deprecado no pg@9) aparece nas integrações do sweeper, do `videos.service` e do `video.processor`. Não quebra nada; vale uma tarefa separada.
  - `tsc --noEmit` e o ESLint nos arquivos alterados passaram limpos. A suíte completa não foi rodada (fica para a verificação final da fase).

### SI-03.12 — Prova ponta a ponta (e2e)
- **Status:** completed
- **Tests:** 5 passing (`test/videos.e2e-spec.ts`, ~17 s)
- **Observations:**
  - O `AppModule` e o `WorkerModule` sobem como dois `TestingModule` separados no mesmo processo. Num único container de DI, o `ConfigModule.forRoot`, o `TypeOrmModule.forRootAsync` e o `BullModule.forRootAsync` estariam registrados duas vezes. O worker usa `init()` sem HTTP, como o `src/worker.ts`.
  - O prefixo da fila é `test-e2e-flow`, não o `test-e2e` das outras suítes. Assim o worker do teste não consome jobs antigos que elas deixam no Redis sem consumidor. No `afterAll`, o worker fecha primeiro e depois a fila é limpa com `obliterate({ force: true })`. Isso remove também o job scheduler da varredura (SI-03.11).
  - Fixture: ruído codificado sem perda (`-qp 0`), H.264/AAC, 480x270, 3 s, com cerca de 21,4 MB (2 partes de 16 MiB). Na primeira tentativa, com 640x360, o arquivo passou de 32 MiB e virou 3 partes. Foi gerado com ffmpeg num diretório temporário, dentro do próprio spec, sem alterar `src/test/video-fixtures.ts`.
  - A thumbnail é `thumbnails/{public_id}.jpg`, conforme o plano (nele, `{videoId}` = `public_id`).
  - Arquivo inválido: 4 KiB aleatórios declarados como `video/mp4`. Terminam em `failed` com `PROBE_FAILED` depois das 3 tentativas (~3,7 s).
  - O helper de upload multipart (initiate → part-urls → PUT → complete) é a terceira cópia de lógica parecida entre os e2e. Extrair um helper compartilhado continua como tarefa separada, já registrada no SI-03.5.
  - `tsc --noEmit` e o ESLint no arquivo novo passaram limpos.

### SI-03.13 (amendment of SI-03.8) — Worker exige container real igual ao declared_mime_type
- **Status:** completed
- **Tests:** 44 passing (38 unit `video.processor.spec`; 6 integração `video.processor`)
- **Observations:**
  - Appended by /plan-build append-mode on 2026-12-23; tracks delta from phase-03-videos/TD-07 Revision 2026-12-23.
  - O mapeamento container → MIME (`mp4` → `video/mp4`, `webm` → `video/webm`) fica em `src/worker/video-format.ts` (`matchesDeclaredMimeType`), tipado contra `ALLOWED_VIDEO_MIME_TYPES` para não aceitar um MIME fora da lista. A checagem roda logo após a allowlist e antes de gravar metadados ou gerar thumbnail.
  - O `buildVideo` do teste unitário passou a ter `declared_mime_type: 'video/mp4'` por padrão, e os casos WebM aceitos da allowlist agora declaram `video/webm`. Sem isso, os testes antigos cairiam na nova checagem.
  - O teste de integração confirma também que o objeto mantém o Content-Type declarado (`video/mp4`), sem reescrita.
  - Ao abrir o progress, o cabeçalho ainda dizia `completed` e `12/12`, apesar dos 5 SIs de emenda pendentes. Corrigido para `in_progress` e `13/17`.
  - `tsc --noEmit` passou. ESLint nos 4 arquivos alterados passou depois do `--fix` de formatação no spec unitário. A suíte completa não foi rodada; fica para a verificação final.

### SI-03.14 (amendment of SI-03.6) — completeUpload com transição condicional e releitura quando não afeta linhas
- **Status:** completed
- **Tests:** 94 passing (74 unit `videos.service.spec`, dos quais 6 novos da releitura; 8 integração `videos.service`, dos quais 2 novos; 5 e2e `videos-upload-complete-concurrency`, derivados da spec; 7 e2e `videos-upload-complete`, regressão do SI-03.6)
- **Observations:**
  - Appended by /plan-build append-mode on 2026-12-23; tracks delta from phase-03-videos/TD-10 Revisions 2026-12-23 (both entries).
  - Preflight: `stat -c` não existe no macOS; as mtimes foram lidas com `stat -f %m`. Nenhuma spec ficou STALE (a maior diferença foi 422 s, dentro da janela de 10 min).
  - A releitura fica num método privado (`settleLostTransition`). Se a releitura ainda encontrar `uploading` (não deveria acontecer, porque o update é condicionado a esse estado), lança `Error` genérico (500), tratado como invariante quebrada, como nos SIs anteriores.
  - Caminho de `SIZE_MISMATCH`: o update para `failed` também ficou condicional, mas quando ele não afeta linhas o serviço não relê o vídeo e mantém o `UploadSizeMismatchException` (400). O objeto já foi apagado antes do update, e o ramo `processing` da releitura republicaria um job para um objeto que não existe mais. O plano não separa esse caso.
  - O ramo `ready` do AC #4 já era barrado antes do storage (`requireUploadingUploadId` responde 409 sem tocar no objeto). A releitura cobre só o caso em que o vídeo vira `ready` entre o complete no storage e o update.
  - Nos testes, a corrida é simulada com `mockImplementationOnce` em `StorageService.completeMultipartUpload`. Dentro do mock, o próprio método é chamado de novo, e essa chamada já cai na implementação real porque o Jest consome o "once" antes de executá-lo. Não usei `.bind`: com `strictBindCallApply: false` ele devolve `any`, o que quebra o ESLint (`no-unsafe-*`).
  - O teste de duas chamadas concorrentes usa o MinIO real, sem barreira. Ele passou em todas as execuções, mas depende da ordem com que o MinIO atende os dois `CompleteMultipartUpload`. Se ficar instável, o caminho é sincronizar as duas chamadas no spy.
  - `tsc --noEmit` passou e o ESLint ficou limpo nos 4 arquivos alterados, depois do `--fix` de formatação. A suíte completa não foi rodada; fica para a verificação final.

### SI-03.15 (amendment of SI-03.8 + SI-03.11) — Falha terminal apaga objeto e thumbnail
- **Status:** completed
- **Tests:** 68 passing (49 unit `video.processor.spec`, dos quais 11 novos; 8 integração `video.processor`, dos quais 2 novos; 11 integração `stuck-videos.sweeper`, dos quais 5 novos)
- **Observations:**
  - Appended by /plan-build append-mode on 2026-12-23; tracks delta from phase-03-videos/TD-11 Revision 2026-12-23 (item 1).
  - Preflight: `stat -c` não existe no macOS; as mtimes foram lidas com `stat -f %m`. Nenhuma spec ficou STALE (maior diferença 422 s). O SI-03.15 não tem `**Test Specs:**`.
  - A limpeza fica em `src/worker/video-files.cleanup.ts` (`deleteFailedVideoFiles` + `buildThumbnailKey`), usada pelo processor e pelo sweeper. Apaga as duas chaves em sequência; cada delete com erro só é logado e o próximo ainda roda. A ausência do objeto não precisa de tratamento: o `DeleteObject` do S3/MinIO já é idempotente.
  - Processor: `markFailed` virou `failAndCleanUp`, que só apaga com `affected > 0`. O `onFailed` passou a ler o vídeo (`id`, `public_id`, `storage_key`) antes do update, porque o job só traz o `videoId`; vídeo inexistente vira no-op com warn.
  - Sweeper: `findStale` passou a selecionar `public_id`. No `UPLOAD_ABANDONED`, "objeto já completo" é decidido por `headObject` depois do update vencedor; se o `headObject` falhar, o erro é logado e a limpeza não acontece. O plano não diz como detectar o objeto completo.
  - Ajuste em teste do SI-03.13: a integração "WebM declarado como video/mp4" afirmava que o objeto continuava no bucket com `Content-Type: video/mp4`. Isso contradiz este SI, então a asserção virou "objeto apagado".
  - As corridas do sweeper são simuladas com `mockImplementationOnce` em `abortMultipartUpload` / `getJobState`, chamando o próprio método por dentro (cai na implementação real). Sem `.bind`, como no SI-03.14.
  - O `SIZE_MISMATCH` do `VideosService.completeUpload` continua apagando só o objeto (não há thumbnail nesse estado). Fora do escopo.
  - `tsc --noEmit` passou; ESLint limpo nos 6 arquivos alterados depois de um ajuste de formatação no sweeper. A suíte completa não foi rodada; fica para a verificação final.

### SI-03.16 (amendment of SI-03.4) — initiateUpload aborta o multipart quando falha depois de criá-lo
- **Status:** completed
- **Tests:** 77 passing (`videos.service.spec`, dos quais 3 novos de `initiateUpload`)
- **Observations:**
  - Appended by /plan-build append-mode on 2026-12-23; tracks delta from phase-03-videos/TD-11 Revision 2026-12-23 (item 2).
  - Preflight: `stat -c` não existe no macOS; as mtimes foram lidas com `stat -f %m`. Nenhuma spec ficou STALE (maior diferença 422 s). O SI-03.16 não tem `**Test Specs:**`.
  - A limpeza fica num método privado (`abortOrphanedUpload`), chamado no `catch` antes da compensação que já existia (apagar o rascunho). Falha no abort é logada com `logger.error` (só o `name` do erro) e o erro original é relançado.
  - O `delete` do rascunho no mesmo `catch` não tem try/catch próprio: se ele falhar, o erro dele substitui o original. Isso já existia no SI-03.4 e o plano só cobre o abort; fica como tarefa separada.
  - Não há teste de integração com `ListMultipartUploads` (o AC menciona isso, mas a tabela de testes do SI lista só o unitário). O abort em si já é coberto pelas integrações do `StorageService`.
  - Não consultei o context7: o SI só reaproveita `StorageService.abortMultipartUpload` e o `Logger` do Nest, já usados no projeto.
  - `tsc --noEmit` passou; ESLint limpo nos 2 arquivos depois do `--fix` de formatação no spec. A suíte completa não foi rodada; fica para a verificação final.

### SI-03.17 (amendment of SI-03.11) — Sweeper pagina por keyset até esgotar
- **Status:** completed
- **Tests:** 14 passing (integração `stuck-videos.sweeper`, dos quais 3 novos de paginação por keyset)
- **Observations:**
  - Appended by /plan-build append-mode on 2026-12-23; tracks delta from phase-03-videos/TD-11 Revision 2026-12-23 (item 3).
  - Preflight: `stat -c` não existe no macOS; as mtimes foram lidas com `stat -f %m`. Nenhuma spec ficou STALE (maior diferença 422 s). O SI-03.17 não tem `**Test Specs:**`.
  - `findStale` virou um async generator que pagina com QueryBuilder (`getRawMany`), ordenando por `updated_at, id` e filtrando a próxima página por `(updated_at, id) > (cursor)`. Termina quando uma página vem menor que `SWEEP_BATCH_SIZE`. O TD-11 também permitia excluir os registros pulados da consulta; segui a opção do plano (keyset).
  - O `updated_at` do cursor é lido como texto (`CAST(... AS text)`) e convertido de volta para `timestamptz` na comparação. Um `Date` do JS perde os microssegundos do Postgres. Com o cursor truncado, a última linha da página voltaria a ser maior que ele e a varredura entraria em loop.
  - Não houve migration: o índice (`processing_status`, `updated_at`) continua igual, e o `id` entrou só na ordenação, como pede o plano.
  - Os testes criam uma página inteira (`SWEEP_BATCH_SIZE` = 100) de registros pulados, todos com o mesmo `updated_at`, para exercitar o desempate por `id`. Os cenários são: jobs pendentes em `processing` (o AC do plano), aborts falhando em `uploading` e duas execuções seguidas. No cenário de abort, o vídeo candidato não tem multipart, para que o spy só precise rejeitar (sem `.bind`, como nos SIs 03.14 e 03.15).
  - Consultei o context7 (TypeORM 0.3.28, `orderBy`/`addOrderBy`/`getRawMany`).
  - `tsc --noEmit` passou. O ESLint ficou limpo nos 3 arquivos alterados depois de corrigir uma variável de desestruturação não usada. A suíte completa não foi rodada; fica para a verificação final.

### SI-03.18 (amendment of SI-03.2 + SI-03.5) — URLs de parte assinam o tamanho exato de cada parte
- **Status:** completed
- **Tests:** unit + integração do SI 89 passing; e2e `videos-upload-part-size` 3 passing; suíte completa 355 (unit/integração) e 91 (e2e) passing
- **Observations:**
  - Appended by /plan-build append-mode on 2026-12-23; tracks delta from phase-03-videos/TD-02 Revision 2026-12-23 (ContentLength por parte).
  - Passar `ContentLength` no `UploadPartCommand` já coloca `content-length` em `X-Amz-SignedHeaders`; não foi preciso usar `signableHeaders` no `getSignedUrl`.
  - `test/videos-upload-complete.e2e-spec.ts` foi ajustado fora da lista do plano: `tamanho-divergente-falha-o-video` enviava uma parte menor que o declarado, o que o storage agora recusa com `403`. O teste passou a declarar duas partes e concluir só com a primeira, com as mesmas asserções.

### SI-03.19 (amendment of SI-03.4) — filename rejeita caracteres de controle e conta code points
- **Status:** completed
- **Tests:** unit `create-video.dto.spec` 15 passing; e2e `videos-create-filename` 4 passing
- **Observations:**
  - Appended by /plan-build append-mode on 2026-12-23; tracks delta from phase-03-videos/TD-02 Revision 2026-12-23 (validação de filename).
  - O validador próprio ficou em `src/videos/validators/is-video-filename.validator.ts`.
  - `openapi.json` foi regenerado sem diff: `openapi:export` roda via `ts-node`, sem o plugin do Swagger, e os DTOs de request saem com `properties: {}`. A descrição nova de `filename` (JSDoc) só aparece na app compilada pelo Nest CLI. Fora do escopo: fazer o export aplicar o plugin.
  - Com o `@Length` removido, o plugin deixa de inferir `minLength`/`maxLength` de `filename`; o limite está na descrição do campo.
  - `tsc --noEmit` e ESLint (arquivos do SI) passaram. A suíte completa não foi rodada; fica para a verificação final.

### SI-03.20 (amendment of SI-03.7) — abortUpload apaga também o objeto completo
- **Status:** completed
- **Tests:** suíte completa: 373 unit/integração e 98 e2e passando
- **Observations:**
  - Appended by /plan-build append-mode on 2026-12-23; tracks delta from phase-03-videos/TD-11 Revision 2026-12-23 (abortUpload).
  - **Mudança de plano (aprovada em 2026-12-23):** a primeira versão só apagava o objeto quando o abort respondia `NoSuchUpload`. O MinIO responde sucesso ao abort de um upload já concluído (e também de um `uploadId` inexistente), então o objeto continuava órfão. Agora o delete condicional da linha e o `deleteObject` rodam sempre, na mesma transação, depois do abort.
  - A transação mantém uma conexão do banco e o lock da linha durante a chamada `deleteObject`.
  - `tsc --noEmit` passou; ESLint e Prettier passaram em `src/videos` e `test`. O `npm run lint` do projeto inteiro não foi rodado; fica para a verificação final.

## Verificação final (2026-12-23, `dev` em `edab2cd`)

Executada em um clone limpo, com volumes novos (projeto Compose separado, sem publicar portas).

| Comando | Resultado |
|---|---|
| `npm ci` | ok |
| `npm run migration:run` | ok |
| `npm test -- --runInBand` | 39 suites, 398 testes passando |
| `npm run test:e2e` | 14 suites, 98 testes passando |
| `npx tsc --noEmit` | código 0 |
| `npm run lint` | 0 erros, 1 warning (`no-unsafe-argument` em `auth.service.integration-spec.ts`) |
| `npm run build` | ok |

Correções posteriores aos SIs: PR #36 (erros do storage no `complete`), PR #37 (limite do TTL das URLs) e PR #38 (o `openapi:export` passa a compilar pelo Nest CLI, então os DTOs de request deixam de sair com `properties: {}`, o que supera as observações dos SI-03.4 e SI-03.19).
