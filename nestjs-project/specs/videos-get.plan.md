---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.9
target_file: test/videos-get.e2e-spec.ts
---

# GET /videos/:id — Test Plan

## Application Overview

`GET /videos/:id` deixa o dono acompanhar o ciclo de vida do vídeo (`uploading`, `processing`, `ready`, `failed`) e ver os metadados extraídos pelo worker. `id` é o `public_id`; campos internos (`storage_key`, `multipart_upload_id`, `thumbnail_key`, uuid interno) nunca são expostos.

## Test Scenarios

### 1. Consultar status e metadados do vídeo

**Setup:** `beforeEach` com `cleanAllTables(dataSource)`; `AppModule` via `Test.createTestingModule(...).compile()` com `ValidationPipe` e filtros globais iguais aos de `test/auth.e2e-spec.ts`; dois usuários confirmados com canal (dono e outro); vídeo do dono criado por `POST /videos`; MinIO do Compose no ar.

#### 1.1. dono-ve-status-e-metadados

**Covers AC:** #1, #2
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. GET /videos/:id como dono, com o vídeo em `uploading`
    - expect: status `200` com `id` igual ao `public_id`, `processing_status: "uploading"`, `publication_status: "draft"`
    - expect: `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec`, `container`, `bitrate`, `size_bytes` são `null`
    - expect: o corpo não tem as chaves `storage_key`, `multipart_upload_id`, `thumbnail_key` nem o uuid interno
  2. Atualizar o vídeo no banco para `ready` com metadados preenchidos e repetir o GET
    - expect: status `200` com `processing_status: "ready"` e os metadados gravados

#### 1.2. nao-dono-inexistente-ou-malformado-retorna-404

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. GET /videos/:id com o token do outro usuário
    - expect: status `404` com `error: "VIDEO_NOT_FOUND"`
  2. GET /videos/AAAAAAAAAAA (11 chars válidos, inexistente) como dono
    - expect: status `404` com `error: "VIDEO_NOT_FOUND"`
  3. GET /videos/abc (malformado) como dono
    - expect: status `404` com `error: "VIDEO_NOT_FOUND"`

#### 1.3. exige-autenticacao

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. GET /videos/:id sem header `Authorization`
    - expect: status `401`
