---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.5
target_file: test/videos-upload-part-urls.e2e-spec.ts
---

# POST /videos/:id/upload/part-urls — Test Plan

## Application Overview

`POST /videos/:id/upload/part-urls` entrega ao dono de um vídeo em `uploading` as URLs assinadas de `UploadPart` (no endpoint público do storage) para as partes pedidas, com o tempo de expiração. Não-donos recebem `404 VIDEO_NOT_FOUND`, para não confirmar a existência do id.

## Test Scenarios

### 1. Assinar URLs de parte do upload multipart

**Setup:** `beforeEach` com `cleanAllTables(dataSource)`; `AppModule` via `Test.createTestingModule(...).compile()` com `ValidationPipe` e filtros globais iguais aos de `test/auth.e2e-spec.ts`; dois usuários confirmados com canal (dono e outro), autenticados via `POST /auth/login`; vídeo do dono criado por `POST /videos` com `size_bytes: 52428800` (`part_count: 4`); MinIO e Redis do Compose no ar.

#### 1.1. dono-recebe-urls-assinadas

**Covers AC:** #1, #2
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. POST /videos/:id/upload/part-urls como dono com `{ part_numbers: [1, 2] }`
    - expect: status `200`
    - expect: `parts` tem 2 entradas `{ part_number, url }`, com `part_number` 1 e 2
    - expect: `expires_in` é um inteiro positivo
  2. PUT de um buffer de 16 MiB na `url` da parte 1
    - expect: o storage responde `200` com header `ETag` não vazio

#### 1.2. nao-dono-recebe-404

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. POST /videos/:id/upload/part-urls com o token do outro usuário e `{ part_numbers: [1] }`
    - expect: status `404` com `error: "VIDEO_NOT_FOUND"`

#### 1.3. video-fora-de-uploading-retorna-409

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. Atualizar o vídeo no banco para `processing_status = processing`
  2. POST /videos/:id/upload/part-urls como dono com `{ part_numbers: [1] }`
    - expect: status `409` com `error: "INVALID_UPLOAD_STATE"`

#### 1.4. part-numbers-invalidos-retornam-400

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. POST /videos/:id/upload/part-urls como dono com `{ part_numbers: [0] }`
    - expect: status `400`
  2. POST /videos/:id/upload/part-urls como dono com `{ part_numbers: [5] }` (acima de `part_count: 4`)
    - expect: status `400`
