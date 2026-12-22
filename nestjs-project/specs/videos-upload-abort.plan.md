---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.7
target_file: test/videos-upload-abort.e2e-spec.ts
---

# DELETE /videos/:id/upload — Test Plan

## Application Overview

`DELETE /videos/:id/upload` deixa o dono desistir de um upload em andamento: aborta o upload multipart no storage (liberando as partes) e apaga o rascunho. Só vale para vídeos em `uploading`.

## Test Scenarios

### 1. Abortar upload em andamento

**Setup:** `beforeEach` com `cleanAllTables(dataSource)`; `AppModule` via `Test.createTestingModule(...).compile()` com `ValidationPipe` e filtros globais iguais aos de `test/auth.e2e-spec.ts`; dois usuários confirmados com canal (dono e outro); vídeo do dono criado por `POST /videos` (em `uploading`, com `multipart_upload_id`); MinIO do Compose no ar.

#### 1.1. dono-aborta-e-rascunho-some

**Covers AC:** #1, #2
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. DELETE /videos/:id/upload como dono
    - expect: status `204` sem corpo
    - expect: a tabela `videos` não tem mais a linha do `public_id`
  2. `ListMultipartUploads` no bucket
    - expect: não há upload com o `multipart_upload_id` do vídeo

#### 1.2. video-fora-de-uploading-retorna-409

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. Atualizar o vídeo no banco para `processing_status = processing`
  2. DELETE /videos/:id/upload como dono
    - expect: status `409` com `error: "INVALID_UPLOAD_STATE"`
    - expect: a linha do vídeo continua na tabela

#### 1.3. nao-dono-recebe-404

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. DELETE /videos/:id/upload com o token do outro usuário
    - expect: status `404` com `error: "VIDEO_NOT_FOUND"`
    - expect: a linha do vídeo continua na tabela
