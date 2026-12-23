# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 5/12 completed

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
- **Status:** pending
- **Tests:** -
- **Observations:** none

### SI-03.7 — Endpoint DELETE /videos/:id/upload (abortar upload)
- **Status:** pending
- **Tests:** -
- **Observations:** none

### SI-03.8 — Worker de processamento (ffprobe + thumbnail)
- **Status:** pending
- **Tests:** -
- **Observations:** none

### SI-03.9 — Endpoint GET /videos/:id (status e metadados)
- **Status:** pending
- **Tests:** -
- **Observations:** none

### SI-03.10 — Endpoints GET /videos/:id/stream-url e /download-url
- **Status:** pending
- **Tests:** -
- **Observations:** none

### SI-03.11 — Varredura de estados travados
- **Status:** pending
- **Tests:** -
- **Observations:** none

### SI-03.12 — Prova ponta a ponta (e2e)
- **Status:** pending
- **Tests:** -
- **Observations:** none
