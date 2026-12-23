# Revisão 2 — URLs assinadas de `UploadPart` não limitam o tamanho de cada parte

- **Revisão:** 2 (`/code-review high main...dev`, 2026-12-23, `dev` em `e994224`)
- **Severidade:** important
- **Status:** resolvido
- **Local:** `nestjs-project/src/storage/storage.service.ts:106`

## Problema

`presignUploadPart` assina o `UploadPartCommand` sem `ContentLength`. Cada URL aceita uma parte de até 5 GiB (limite do S3), e não os 16 MiB esperados. O tamanho declarado no `POST /videos` só é conferido no `/upload/complete`, então um usuário pode gravar muito mais que o limite de 10 GiB.

## Cenário

1. O usuário cria um rascunho declarando `size_bytes` = 10 GiB (640 partes).
2. Pede a assinatura de todas as partes e envia 5 GiB em cada URL, cerca de 3,2 TB no total.
3. Nunca chama `/upload/complete`. As partes ficam no bucket até a varredura de 24h.
4. O usuário repete o processo com vários rascunhos.

## Correção sugerida

Assinar o `ContentLength` em cada presign de `UploadPart`: `UPLOAD_PART_SIZE_BYTES` para as partes cheias e o resto para a última, com `content-length` nos headers assinados (`signableHeaders`). A alternativa é trocar por um presigned POST com política de tamanho máximo.

## Resolução

SI-03.18, PR #33. Cada URL de parte assina o `ContentLength` exato; o storage recusa outro tamanho com 403.
