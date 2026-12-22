---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.10
target_file: test/videos-playback-urls.e2e-spec.ts
---

# GET /videos/:id/stream-url e /download-url — Test Plan

## Application Overview

As duas rotas emitem URLs GET assinadas de vida curta, no endpoint público do storage, para o dono de um vídeo `ready`. A `stream-url` serve reprodução progressiva via HTTP Range sobre o original; a `download-url` força `Content-Disposition: attachment` com o nome original (RFC 6266: fallback ASCII em `filename` + `filename*` UTF-8). Os bytes vão direto do storage ao cliente.

## Test Scenarios

### 1. Emitir URLs de streaming e download

**Setup:** `beforeEach` com `cleanAllTables(dataSource)`; `AppModule` via `Test.createTestingModule(...).compile()` com `ValidationPipe` e filtros globais iguais aos de `test/auth.e2e-spec.ts`; dois usuários confirmados com canal (dono e outro); vídeo do dono com `original_filename` = `Minhas "férias".mp4` (aspas e acento), objeto em `videos/{public_id}` gravado direto no MinIO (≥ 2 KiB) e linha atualizada para `processing_status = ready` (sem depender do worker); MinIO do Compose no ar.

#### 1.1. stream-url-aceita-range

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. GET /videos/:id/stream-url como dono
    - expect: status `200` com `url` e `expires_at` ISO-8601 no futuro
  2. GET na `url` com header `Range: bytes=0-1023`
    - expect: status `206 Partial Content` com corpo de 1024 bytes

#### 1.2. download-url-forca-attachment-com-nome-original

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. GET /videos/:id/download-url como dono
    - expect: status `200` com `url` e `expires_at`
  2. GET na `url`
    - expect: header `Content-Disposition` começa com `attachment`
    - expect: `filename*=UTF-8''` traz o `original_filename` percent-encoded
    - expect: `filename="..."` é ASCII, sem aspas internas, barras ou caracteres de controle

#### 1.3. video-nao-pronto-retorna-409

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. Atualizar o vídeo para `processing` e chamar GET /videos/:id/stream-url e GET /videos/:id/download-url como dono
    - expect: as duas respondem `409` com `error: "VIDEO_NOT_READY"`
  2. Atualizar o vídeo para `failed` e repetir as duas chamadas
    - expect: as duas respondem `409` com `error: "VIDEO_NOT_READY"`

#### 1.4. nao-dono-recebe-404

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. GET /videos/:id/stream-url e GET /videos/:id/download-url com o token do outro usuário
    - expect: as duas respondem `404` com `error: "VIDEO_NOT_FOUND"`

#### 1.5. url-expirada-e-recusada

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-22T21:28:44Z

**Steps:**
  1. Obter uma `stream-url` com o TTL de presign reduzido para 1 s no teste (override de config) e esperar passar `expires_at`
  2. GET na `url`
    - expect: o storage responde `403` (assinatura expirada)
