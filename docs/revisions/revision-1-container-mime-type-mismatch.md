# Revisão 1 — O Content-Type salvo pode não bater com o arquivo real

- **Revisão:** 1 (`/code-review high main...dev`, 2026-12-23, `dev` em `81ee78e`)
- **Severidade:** important
- **Status:** resolvido
- **Local:** `nestjs-project/src/worker/video.processor.ts:116`

## Problema

O worker aceita qualquer container permitido sem compará-lo com o `declared_mime_type`. Como o `createMultipartUpload` grava o tipo declarado no objeto, um vídeo pode chegar a `ready` com um Content-Type que não corresponde ao arquivo.

## Cenário

O cliente declara `video/mp4` e envia um WebM válido (VP9/Opus). O ffprobe aceita o arquivo como webm, e o vídeo vira `ready` com `container = webm`. A rota de stream passa a servir esse arquivo como `Content-Type: video/mp4`, e players que confiam no header podem recusá-lo ou detectar o formato errado.

## Correção sugerida

Em `process()`, falhar com `UNSUPPORTED_FORMAT` quando `format.container` não bater com o `declared_mime_type`, ou reescrever o Content-Type do objeto com o tipo real.

## Resolução

SI-03.13, PR #24. O worker falha com `UNSUPPORTED_FORMAT` quando o container não bate com o `declared_mime_type`.
