# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 1/12 completed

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
- **Status:** pending
- **Tests:** -
- **Observations:** none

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
