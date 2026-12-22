---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.4
target_file: test/videos-create.e2e-spec.ts
---

# POST /videos — Test Plan

## Application Overview

`POST /videos` pré-cadastra o vídeo do usuário autenticado como rascunho (`processing_status: uploading`, `publication_status: draft`) e abre um upload multipart no storage, devolvendo o `public_id` e o particionamento (16 MiB por parte). Os bytes do vídeo nunca passam pela API; o cliente usa as URLs de parte de `POST /videos/:id/upload/part-urls`.

## Test Scenarios

### 1. Iniciar upload e criar rascunho

**Setup:** `beforeEach` com `cleanAllTables(dataSource)`; `AppModule` via `Test.createTestingModule(...).compile()` com `ValidationPipe` e filtros globais iguais aos de `test/auth.e2e-spec.ts`; usuário confirmado com canal, autenticado via `POST /auth/login`; MinIO e Redis do Compose no ar.

#### 1.1. cria-rascunho-com-particionamento

**Covers AC:** #1, #5
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. POST /videos com `Authorization: Bearer <token>` e body `{ filename: "Minhas férias.mp4", size_bytes: 52428800, mime_type: "video/mp4" }`
    - expect: status `201`
    - expect: `id` casa `^[0-9A-Za-z]{11}$`
    - expect: `title: "Minhas férias"`, `processing_status: "uploading"`, `publication_status: "draft"`, `part_size_bytes: 16777216`, `part_count: 4`
  2. Consultar a tabela `videos` pelo `public_id` retornado
    - expect: `channel_id` é o canal do usuário autenticado
    - expect: `original_filename`, `declared_size_bytes` e `declared_mime_type` iguais ao body
    - expect: `multipart_upload_id` preenchido

#### 1.2. rejeita-mime-fora-da-allowlist

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. POST /videos autenticado com `mime_type: "video/x-matroska"` e demais campos válidos
    - expect: status `400` no envelope `{ statusCode, error, message }`
    - expect: a tabela `videos` continua vazia

#### 1.3. rejeita-tamanho-acima-de-10gib

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. POST /videos autenticado com `size_bytes: 10737418241` e demais campos válidos
    - expect: status `400`
    - expect: a tabela `videos` continua vazia

#### 1.4. exige-autenticacao

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. POST /videos sem header `Authorization`, com body válido
    - expect: status `401`
    - expect: a tabela `videos` continua vazia
