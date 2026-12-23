# Revisão 1 — Vídeos que falham deixam o upload no bucket para sempre

- **Revisão:** 1 (`/code-review high main...dev`, 2026-12-23, `dev` em `81ee78e`)
- **Severidade:** important
- **Status:** resolvido
- **Local:** `nestjs-project/src/worker/video.processor.ts:118`

## Problema

Só a falha `SIZE_MISMATCH` apaga o objeto. Nos casos abaixo, o upload original (até 10 GiB) fica no bucket, e nenhuma rotina posterior limpa vídeos que falharam:

- `UNSUPPORTED_FORMAT` (linha 118);
- `PROBE_FAILED` e `THUMBNAIL_FAILED` (em `onFailed`);
- `UPLOAD_ABANDONED` marcado pelo sweeper depois que o storage já completou o upload (`stuck-videos.sweeper.ts:109`).

## Cenário

Um usuário envia um MKV HEVC de 10 GiB. O worker marca `UNSUPPORTED_FORMAT` e lança `UnrecoverableError`. O objeto de 10 GiB em `videos/<public_id>` continua no storage gerando custo, e nenhum caminho do código o remove.

## Correção sugerida

Chamar `deleteObject` (e apagar a thumbnail, se existir) ao mover o vídeo para qualquer estado terminal de falha, ou fazer essa limpeza no sweep.

## Resolução

SI-03.15, PR #26. Ao mover o vídeo para `failed`, o worker e o sweeper apagam o objeto e a thumbnail.
