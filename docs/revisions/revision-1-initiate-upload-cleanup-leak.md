# Revisão 1 — A limpeza do `initiateUpload` pode deixar um upload aberto e esconder o erro original

- **Revisão:** 1 (`/code-review high main...dev`, 2026-12-23, `dev` em `81ee78e`)
- **Severidade:** important
- **Status:** resolvido
- **Local:** `nestjs-project/src/videos/videos.service.ts:142`

## Problema

- Se o `createMultipartUpload` funciona mas o `videoRepository.update` falha, o catch apaga a linha sem abortar o multipart upload.
- Se o `delete` também falhar, o erro dele substitui o erro original.

## Cenário

A conexão com o banco cai logo depois que o `CreateMultipartUpload` funciona. O update falha e a linha é apagada (ou o delete também falha, e só o erro do delete é registrado). O upload aberto deixa de estar ligado a qualquer linha, então nem o sweeper nem o abort conseguem liberá-lo. Em produção no S3, as partes incompletas se acumulam se não houver uma regra de lifecycle.

## Correção sugerida

- No catch, chamar `abortMultipartUpload` quando `multipart_upload_id` já tiver sido definido.
- Envolver a limpeza em try/catch próprio, para que o `err` original seja sempre relançado.

## Resolução

SI-03.16, PR #27. O multipart upload é abortado quando o `initiateUpload` falha. No PR #29, uma falha no `delete` do rascunho passou a ser só registrada em log, e o erro original é sempre relançado.
