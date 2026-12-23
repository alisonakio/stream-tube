---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.18
target_file: test/videos-upload-part-size.e2e-spec.ts
---

# POST /videos/:id/upload/part-urls (tamanho de parte assinado) — Test Plan

## Application Overview

As URLs de `UploadPart` entregues por `POST /videos/:id/upload/part-urls` assinam o `ContentLength` de cada parte: `UPLOAD_PART_SIZE_BYTES` (16 MiB) nas partes cheias e `declared_size_bytes - (part_count - 1) * UPLOAD_PART_SIZE_BYTES` na última. Com `content-length` entre os headers assinados, o storage recusa com `403` um `PUT` de tamanho diferente, e o limite de 10 GiB passa a valer já no envio de cada parte, e não só no `/upload/complete`.

## Test Scenarios

### 1. Tamanho de parte assinado na URL

**Setup:** `beforeEach` com `cleanAllTables(dataSource)`; `AppModule` via `Test.createTestingModule(...).compile()` com `ValidationPipe` e filtros globais iguais aos de `test/auth.e2e-spec.ts`; usuário confirmado com canal, autenticado via `POST /auth/login`; vídeo do dono criado por `POST /videos` com `size_bytes: 52428800` (`part_count: 4`, última parte com 2097152 bytes); MinIO do Compose no ar.

#### 1.1. url-assina-content-length

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-23T14:37:22Z

**Steps:**
  1. POST /videos/:id/upload/part-urls como dono com `{ part_numbers: [1, 4] }`
    - expect: status `200` com 2 entradas em `parts`
    - expect: na query string de cada `url`, `X-Amz-SignedHeaders` contém `content-length`

#### 1.2. parte-cheia-aceita-so-16-mib

**Covers AC:** #2, #3
**Source:** auto
**Last sync:** 2026-12-23T14:37:22Z

**Steps:**
  1. POST /videos/:id/upload/part-urls como dono com `{ part_numbers: [1] }`
    - expect: status `200`
  2. PUT de um buffer de 16 MiB + 1 byte (16777217 bytes) na `url` da parte 1
    - expect: o storage responde `403`
  3. PUT de um buffer de exatamente 16 MiB (16777216 bytes) na mesma `url`
    - expect: o storage responde `200` com header `ETag` não vazio

#### 1.3. ultima-parte-aceita-so-o-resto

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-23T14:37:22Z

**Steps:**
  1. POST /videos/:id/upload/part-urls como dono com `{ part_numbers: [4] }`
    - expect: status `200`
  2. PUT de um buffer de 16 MiB na `url` da parte 4
    - expect: o storage responde `403`
  3. PUT de um buffer de exatamente 2097152 bytes na mesma `url`
    - expect: o storage responde `200` com header `ETag` não vazio
