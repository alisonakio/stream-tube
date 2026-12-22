# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 2/12 completed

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
- **Status:** pending
- **Tests:** -
- **Observations:** none

### SI-03.4 — Endpoint POST /videos (iniciar upload + rascunho)
- **Status:** pending
- **Tests:** -
- **Observations:** none

### SI-03.5 — Endpoint POST /videos/:id/upload/part-urls
- **Status:** pending
- **Tests:** -
- **Observations:** none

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
