---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.14
target_file: test/videos-upload-complete-concurrency.e2e-spec.ts
---

# POST /videos/:id/upload/complete (concorrência) — Test Plan

## Application Overview

`POST /videos/:id/upload/complete` faz as transições `uploading → processing` e `uploading → failed` com update condicional a `processing_status = uploading`. Quando o update não afeta nenhuma linha, o vídeo é relido: linha ausente (abort) ou `failed` (sweeper) → o objeto completado é apagado e a resposta é `409`; `processing` → nada é apagado, o job é republicado (`jobId = videoId` deduplica) e a resposta é `202`; `ready` → nada é apagado e a resposta é `409`. No sucesso, `failure_reason` é limpo.

## Test Scenarios

### 1. Corridas no completeUpload

**Setup:** `beforeEach` com `cleanAllTables(dataSource)` e limpeza da fila `video-processing` (com `QUEUE_PREFIX` de teste); `AppModule` via `Test.createTestingModule(...).compile()` com `ValidationPipe` e filtros globais iguais aos de `test/auth.e2e-spec.ts`; usuário confirmado com canal; vídeo do dono criado por `POST /videos` e partes enviadas via URLs de `part-urls`, guardando os ETags; MinIO e Redis do Compose no ar. Para simular a corrida, um spy em `StorageService.completeMultipartUpload` chama a implementação real e, antes de retornar, altera a linha do vídeo direto no banco.

#### 1.1. abort-concorrente-apaga-objeto-e-retorna-409

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-23T12:49:11Z

**Steps:**
  1. Configurar o spy para, depois de concluir o multipart, apagar a linha do vídeo (simula `DELETE /videos/:id/upload` concorrente)
  2. POST /videos/:id/upload/complete como dono com todas as `parts`
    - expect: status `409` com `error: "INVALID_UPLOAD_STATE"`
    - expect: `HeadObject` em `videos/{public_id}` não encontra o objeto
    - expect: a fila `video-processing` não tem job para o vídeo

#### 1.2. sweeper-concorrente-apaga-objeto-e-retorna-409

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-23T12:49:11Z

**Steps:**
  1. Configurar o spy para, depois de concluir o multipart, gravar `processing_status = failed` e `failure_reason = UPLOAD_ABANDONED` na linha do vídeo (simula o sweeper)
  2. POST /videos/:id/upload/complete como dono com todas as `parts`
    - expect: status `409` com `error: "INVALID_UPLOAD_STATE"`
    - expect: `HeadObject` em `videos/{public_id}` não encontra o objeto
    - expect: o vídeo continua `failed` com `failure_reason = UPLOAD_ABANDONED`

#### 1.3. chamadas-concorrentes-preservam-objeto-e-um-job

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-23T12:49:11Z

**Steps:**
  1. Disparar duas chamadas POST /videos/:id/upload/complete do dono em paralelo (`Promise.all`), com o mesmo body
    - expect: as duas respostas têm status `202`
    - expect: o vídeo está em `processing_status = processing`
    - expect: a fila tem um único job para o vídeo
    - expect: `HeadObject` em `videos/{public_id}` encontra o objeto com tamanho igual a `size_bytes`

#### 1.4. repeticao-em-ready-nao-apaga-objeto

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-23T12:49:11Z

**Steps:**
  1. Concluir o upload com sucesso (`202`)
  2. Atualizar o vídeo no banco para `processing_status = ready` e repetir POST /videos/:id/upload/complete com o mesmo body
    - expect: status `409` com `error: "INVALID_UPLOAD_STATE"`
    - expect: `HeadObject` em `videos/{public_id}` ainda encontra o objeto

#### 1.5. sucesso-limpa-failure-reason

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-23T12:49:11Z

**Steps:**
  1. Gravar no banco um `failure_reason` qualquer na linha do vídeo, mantendo `processing_status = uploading`
  2. POST /videos/:id/upload/complete como dono com todas as `parts`
    - expect: status `202` com `processing_status: "processing"`
    - expect: a linha do vídeo tem `failure_reason = null`
