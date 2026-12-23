---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.19
target_file: test/videos-create-filename.e2e-spec.ts
---

# POST /videos (validação de filename) — Test Plan

## Application Overview

`POST /videos` valida `filename` antes de gravar o rascunho: recusa caracteres de controle (`\p{Cc}`, inclusive `\u0000`) e mede o tamanho em code points (`Array.from(filename).length`, 1..255), que é como o Postgres conta em `original_filename varchar(255)`. Valores que antes passavam pelo `@Length` e quebravam o insert com `500` passam a receber o `400` de validação.

## Test Scenarios

### 1. Validação do filename no início do upload

**Setup:** `beforeEach` com `cleanAllTables(dataSource)`; `AppModule` via `Test.createTestingModule(...).compile()` com `ValidationPipe` e filtros globais iguais aos de `test/auth.e2e-spec.ts`; usuário confirmado com canal, autenticado via `POST /auth/login`; MinIO do Compose no ar. Todos os bodies usam `size_bytes: 52428800` e `mime_type: "video/mp4"`.

#### 1.1. caractere-nul-retorna-400

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-23T14:37:22Z

**Steps:**
  1. POST /videos com `filename: "a\u0000.mp4"`
    - expect: status `400` com o envelope de erro de validação
    - expect: a tabela `videos` continua vazia

#### 1.2. mais-de-255-code-points-retorna-400

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-23T14:37:22Z

**Steps:**
  1. POST /videos com `filename` = 200 letras `a` seguidas de 200 caracteres U+FE0F
    - expect: status `400` com o envelope de erro de validação
    - expect: a tabela `videos` continua vazia

#### 1.3. exatamente-255-code-points-retorna-201

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-23T14:37:22Z

**Steps:**
  1. POST /videos com `filename` de exatamente 255 code points (251 letras `a` + `.mp4`)
    - expect: status `201`
    - expect: a tabela `videos` tem a linha com `original_filename` igual ao `filename` enviado

#### 1.4. nome-com-acentos-continua-valido

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-23T14:37:22Z

**Steps:**
  1. POST /videos com `filename: "Minhas férias.mp4"`
    - expect: status `201` com `title: "Minhas férias"`
