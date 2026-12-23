# Revisão 2 — Abortar o upload pode deixar o vídeo completo no bucket para sempre

- **Revisão:** 2 (`/code-review high main...dev`, 2026-12-23, `dev` em `e994224`)
- **Severidade:** important
- **Status:** resolvido
- **Local:** `nestjs-project/src/videos/videos.service.ts:354`

## Problema

Em `abortUpload`, o erro `NoSuchUpload` é lido como "um abort anterior já chegou ao storage" e a linha é apagada em seguida. Mas o storage também responde `NoSuchUpload` quando um `completeUpload` anterior concluiu o `CompleteMultipartUpload` e falhou antes de atualizar o banco. Nesse caso o objeto completo já existe no bucket.

## Cenário

1. `POST /videos/:id/upload/complete` conclui o `CompleteMultipartUpload`. Em seguida, o update no banco (ou o processo) falha, e a linha continua `uploading`.
2. O usuário chama `DELETE /videos/:id/upload`.
3. O abort no storage responde `NoSuchUpload`, que é ignorado, e a linha é apagada.
4. O objeto `videos/<public_id>` (até 10 GiB) nunca é removido: nenhuma linha aponta mais para ele, e o sweeper só percorre linhas.

## Correção sugerida

Quando o abort responder `NoSuchUpload`, chamar `headObject` e, se o objeto existir, `deleteObject` na chave antes de apagar a linha. É o mesmo tratamento que o sweeper já faz no caminho `hasStoredObject`.

## Resolução

SI-03.20, PR #35. O `abortUpload` apaga a linha e o objeto na mesma transação, depois do abort.
