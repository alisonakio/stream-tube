---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.6
target_file: test/videos-upload-complete.e2e-spec.ts
---

# POST /videos/:id/upload/complete — Test Plan

## Application Overview

`POST /videos/:id/upload/complete` fecha o upload multipart no storage, confere o tamanho do objeto final com o declarado, passa o vídeo para `processing` e publica o job `process-video` na fila `video-processing` (`jobId = videoId`). É idempotente enquanto o vídeo está em `processing`; em `ready` ou `failed` responde `409`.

## Test Scenarios

### 1. Concluir upload e enfileirar processamento

**Setup:** `beforeEach` com `cleanAllTables(dataSource)` e limpeza da fila `video-processing` (com `QUEUE_PREFIX` de teste, para não disputar jobs com o `video-worker`); `AppModule` via `Test.createTestingModule(...).compile()` com `ValidationPipe` e filtros globais iguais aos de `test/auth.e2e-spec.ts`; dois usuários confirmados com canal (dono e outro); vídeo do dono criado por `POST /videos` com `size_bytes` = tamanho do buffer de teste, e partes enviadas via URLs de `part-urls`, guardando os ETags; MinIO e Redis do Compose no ar.

#### 1.1. conclui-e-enfileira-job

**Covers AC:** #1, #2
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. POST /videos/:id/upload/complete como dono com todas as `parts` `{ part_number, etag }` em ordem crescente
    - expect: status `202` com `processing_status: "processing"`
  2. `HeadObject` em `videos/{public_id}` no bucket
    - expect: o objeto existe com tamanho igual a `size_bytes`
  3. Consultar a fila `video-processing`
    - expect: existe um job `process-video` com `jobId` e `data.videoId` do vídeo
    - expect: a linha do vídeo tem `multipart_upload_id = null`

#### 1.2. etag-errado-retorna-invalid-upload-parts

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. POST /videos/:id/upload/complete como dono com um `etag` adulterado em uma das partes
    - expect: status `400` com `error: "INVALID_UPLOAD_PARTS"`
    - expect: o vídeo continua com `processing_status = uploading`

#### 1.3. repeticao-em-processing-e-idempotente

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. Concluir o upload com sucesso (`202`)
  2. Repetir POST /videos/:id/upload/complete com o mesmo body
    - expect: status `202`
    - expect: a fila tem um único job para o vídeo
  3. Atualizar o vídeo no banco para `ready` e repetir a chamada
    - expect: status `409` com `error: "INVALID_UPLOAD_STATE"`
  4. Atualizar o vídeo no banco para `failed` e repetir a chamada
    - expect: status `409` com `error: "INVALID_UPLOAD_STATE"`

#### 1.4. tamanho-divergente-falha-o-video

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. Criar o vídeo com `size_bytes` diferente do total realmente enviado nas partes
  2. POST /videos/:id/upload/complete como dono com as partes corretas
    - expect: status `400` com `error: "UPLOAD_SIZE_MISMATCH"`
    - expect: `HeadObject` em `videos/{public_id}` não encontra o objeto
    - expect: o vídeo fica `processing_status = failed` com `failure_reason = SIZE_MISMATCH`

#### 1.5. falha-no-publish-e-recuperada-na-repeticao

**Covers AC:** #6
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. Fazer `queue.add` falhar uma vez (spy no `Queue` injetado) e chamar POST /videos/:id/upload/complete como dono
    - expect: a chamada falha (5xx) depois do storage concluir o upload
  2. Restaurar o `queue.add` e repetir a chamada com o mesmo body
    - expect: status `202`
    - expect: o vídeo está em `processing` e a fila tem um job para ele

#### 1.6. nao-dono-recebe-404

**Covers AC:** #7
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. POST /videos/:id/upload/complete com o token do outro usuário e as partes do dono
    - expect: status `404` com `error: "VIDEO_NOT_FOUND"`
    - expect: o vídeo continua em `uploading`
