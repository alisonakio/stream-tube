# Revisão 1 — `completeUpload` responde 202 para um vídeo apagado ou que já falhou

- **Revisão:** 1 (`/code-review high main...dev`, 2026-12-23, `dev` em `81ee78e`)
- **Severidade:** important
- **Status:** resolvido
- **Local:** `nestjs-project/src/videos/videos.service.ts:242` (e `:234`)

## Problema

Os updates para `processing` (linha 242) e `SIZE_MISMATCH` (linha 234) filtram só por `id` e não olham `affected`. Um `abortUpload` ou o sweeper rodando ao mesmo tempo podem mudar a linha depois que o storage completa o upload, e o `completeUpload` segue como se nada tivesse acontecido.

## Cenários

1. **Abort concorrente:** o complete A termina o `CompleteMultipartUpload`. O abort B recebe `NoSuchUpload`, que é ignorado, apaga a linha (o status ainda era `uploading`) e responde 204. O update de A atinge 0 linhas, mas A enfileira o job e responde 202. O cliente recebe sucesso para um vídeo apagado, e `videos/<id>` fica no bucket sem nenhuma linha apontando para ele.
2. **Sweeper concorrente:** o sweeper marca o upload como `FAILED`/`UPLOAD_ABANDONED` logo depois da conclusão no storage. A então sobrescreve o status para `processing` e o worker leva o vídeo a `ready`, mas o `failure_reason` continua `UPLOAD_ABANDONED`.

## Correção sugerida

- Filtrar o update por `{ id, processing_status: UPLOADING }`.
- Quando `affected === 0`, lançar `InvalidUploadStateException` e apagar o objeto já completado.
- Limpar `failure_reason` no caminho de sucesso.

## Resolução

SI-03.14, PR #25. Os updates são condicionais a `uploading` e o caminho de sucesso limpa `failure_reason`. No caminho `SIZE_MISMATCH`, um update que não atinge linhas continua respondendo 400 (o objeto já foi apagado).
