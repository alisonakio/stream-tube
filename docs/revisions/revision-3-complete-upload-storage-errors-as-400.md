# Revisão 3 — `upload/complete` responde 400 `INVALID_UPLOAD_PARTS` para qualquer erro do storage

- **Revisão:** 3 (`/code-review high main...dev`, 2026-12-23, `dev` em `58f61cd`)
- **Severidade:** important
- **Status:** resolvido
- **Local:** `nestjs-project/src/videos/videos.service.ts:451`

## Problema

O `closeMultipartUpload` captura qualquer falha do `completeMultipartUpload` e, exceto no caso `NoSuchUpload` com o objeto já gravado, a converte em `InvalidUploadPartsException` (400, "the storage rejected the uploaded parts"). Erros transitórios (rede, timeout, 5xx, throttling) e de configuração (credenciais) viram erro do cliente.

O log grava só o `err.name`, sem código, status HTTP ou mensagem, e a causa real se perde.

## Cenário

1. O cliente terminou de enviar as partes de um vídeo de 10 GiB e chama `POST /videos/:id/upload/complete`.
2. O MinIO reinicia ou dá timeout durante o `CompleteMultipartUpload`.
3. A API responde `400 INVALID_UPLOAD_PARTS`.
4. O cliente conclui que as partes ou ETags estão erradas, aborta e reenvia os 10 GiB, quando uma nova tentativa do `complete` teria funcionado.

## Correção sugerida

- Só devolver `INVALID_UPLOAD_PARTS` para os códigos de validação de parte do S3: `InvalidPart`, `InvalidPartOrder`, `EntityTooSmall` e `NoSuchUpload` sem o objeto.
- Relançar os demais erros, para virarem 5xx que o cliente pode tentar de novo.
- No log, incluir o código e o status HTTP do erro (`$metadata.httpStatusCode`) além do nome.

## Resolução

PR #36 (`bugfix/complete-upload-storage-errors`). O `closeMultipartUpload` só devolve `INVALID_UPLOAD_PARTS` para `InvalidPart`, `InvalidPartOrder`, `EntityTooSmall` e `NoSuchUpload` sem o objeto. Os demais erros sobem e viram 5xx, e o vídeo continua em `uploading`. O log passa a registrar nome, código, status HTTP e mensagem (`describeStorageError`).
