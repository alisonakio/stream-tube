---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.20
target_file: test/videos-upload-abort-orphan-object.e2e-spec.ts
---

# DELETE /videos/:id/upload (objeto já completo no storage) — Test Plan

## Application Overview

Quando um `complete` anterior concluiu o `CompleteMultipartUpload` mas falhou antes de atualizar o banco, o vídeo continua `uploading` e o objeto `videos/{public_id}` já existe no bucket. Nesse caso, `DELETE /videos/:id/upload` aborta no storage (o MinIO responde sucesso; outro storage pode responder `NoSuchUpload`) e, nos dois casos, roda numa mesma transação, nesta ordem, o delete condicional da linha (`processing_status = uploading`) e o `deleteObject`. Com `affected === 0`, responde `409` sem apagar o objeto; se o `deleteObject` falhar, a transação é desfeita e a linha fica para nova tentativa.

## Test Scenarios

### 1. Abort depois de um complete que não chegou ao banco

**Setup:** `beforeEach` com `cleanAllTables(dataSource)`; `AppModule` via `Test.createTestingModule(...).compile()` com `ValidationPipe` e filtros globais iguais aos de `test/auth.e2e-spec.ts`; usuário confirmado com canal; vídeo do dono criado por `POST /videos` com `size_bytes` de uma parte só, parte enviada pela URL de `part-urls` (guardando o ETag) e multipart concluído direto por `StorageService.completeMultipartUpload` (sem chamar `/upload/complete`), de modo que a linha continue `uploading` e o objeto exista no bucket; MinIO do Compose no ar. Os spies em `StorageService` chamam a implementação real, exceto quando o cenário diz o contrário.

#### 1.1. abort-apaga-linha-e-objeto

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-23T14:37:22Z

**Steps:**
  1. DELETE /videos/:id/upload como dono
    - expect: status `204` sem corpo
    - expect: a tabela `videos` não tem mais a linha do `public_id`
    - expect: `HeadObject` em `videos/{public_id}` não encontra o objeto

#### 1.2. falha-no-delete-do-objeto-mantem-a-linha

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-23T14:37:22Z

**Steps:**
  1. Configurar um spy em `StorageService.deleteObject` que rejeita com erro
  2. DELETE /videos/:id/upload como dono
    - expect: status de erro (`5xx`)
    - expect: a linha do vídeo continua na tabela com `processing_status = uploading`
  3. Restaurar o spy e repetir DELETE /videos/:id/upload como dono
    - expect: status `204`
    - expect: nem a linha nem `videos/{public_id}` existem mais

#### 1.3. transicao-concorrente-retorna-409-e-preserva-objeto

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-23T14:37:22Z

**Steps:**
  1. Configurar um spy em `StorageService.abortMultipartUpload` que, antes de chamar a implementação real, grava `processing_status = processing` na linha do vídeo (simula um `complete` concorrente)
  2. DELETE /videos/:id/upload como dono
    - expect: status `409` com `error: "INVALID_UPLOAD_STATE"`
    - expect: a linha do vídeo continua com `processing_status = processing`
    - expect: `HeadObject` em `videos/{public_id}` encontra o objeto
