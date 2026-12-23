# Revisão 3 — `S3_URL_TTL_SECONDS` não tem limite superior e o worker usa o TTL de playback

- **Revisão:** 3 (`/code-review high main...dev`, 2026-12-23, `dev` em `58f61cd`)
- **Severidade:** important
- **Status:** resolvido
- **Local:** `nestjs-project/src/config/env.validation.ts:30`, `nestjs-project/src/worker/video.processor.ts:117`

## Problema

O Joi aceita qualquer inteiro positivo em `S3_URL_TTL_SECONDS`, mas o SigV4 só assina URLs que expiram em até 7 dias (604800 s). Com um valor acima desse limite, o `getSignedUrl` rejeita todas as assinaturas.

O worker assina a URL interna usada por ffprobe/ffmpeg com esse mesmo TTL, que existe para o playback do cliente. As duas configurações ficam acopladas:

- **TTL acima de 7 dias:** o worker falha antes do probe.
- **TTL muito curto:** a URL pode expirar entre o probe e a geração do thumbnail.

## Cenário

1. O deploy sobe com `S3_URL_TTL_SECONDS=1209600` (14 dias), e a validação do Joi passa.
2. O `@smithy/signature-v4` rejeita com "presigned URLs must have an expiration date less than one week".
3. `GET /videos/:id/stream-url` e `GET /videos/:id/download-url` respondem 500.
4. No worker, o `presignGet` falha antes do probe nas 3 tentativas. O `onFailed` registra `PROBE_FAILED` e o `failAndCleanUp` apaga o objeto enviado de **todo vídeo novo**.

Variante: com um TTL de poucos segundos, o probe passa, mas a URL expira antes do ffmpeg extrair o thumbnail, e o vídeo termina como `THUMBNAIL_FAILED`.

## Correção sugerida

- Limitar a variável no Joi: `Joi.number().integer().positive().max(604800)`.
- Dar ao worker um TTL interno próprio (constante ou variável separada), grande o bastante para cobrir probe + ffmpeg + retries e sem depender do TTL de playback.

## Resolução

PR #37 (`bugfix/s3-url-ttl-limit`). O Joi limita `S3_URL_TTL_SECONDS` a 604800 s (7 dias), então um valor maior derruba o start em vez de falhar em todo vídeo. O worker deixa de usar essa variável: assina a URL interna com `WORKER_PRESIGN_TTL_SECONDS` (900 s, em `worker.constants.ts`). Cada tentativa do job assina uma URL nova, então o TTL só precisa cobrir um probe (60 s) e uma extração de frame (120 s).
