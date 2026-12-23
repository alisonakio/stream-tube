# Revisão 2 — `POST /videos` responde 500 para nomes de arquivo que passam pela validação

- **Revisão:** 2 (`/code-review high main...dev`, 2026-12-23, `dev` em `e994224`)
- **Severidade:** important
- **Status:** resolvido
- **Local:** `nestjs-project/src/videos/dto/create-video.dto.ts:11`

## Problema

O `filename` só é validado com `@IsString` e `@Length(1, VIDEO_FILENAME_MAX_LENGTH)`. Dois tipos de valor passam pela validação e são rejeitados pelo Postgres no insert de `insertDraft`, virando um 500 não tratado:

- nome com o caractere NUL (`\u0000`);
- nome cujo tamanho pelo class-validator é ≤ 255, mas com mais de 255 code points. O class-validator não conta U+FE0E nem U+FE0F, e o Postgres conta.

## Cenários

1. `{"filename": "a\u0000.mp4", ...}` falha com `invalid byte sequence for encoding UTF8: 0x00`.
2. Um nome com 200 letras e 200 caracteres U+FE0F falha com `value too long for type character varying(255)`.

Nos dois casos o cliente recebe 500 em vez de 400.

## Correção sugerida

- Rejeitar caracteres de controle no `filename` (no mínimo `\u0000`).
- Medir o tamanho em code points com um validador próprio (por exemplo, `Array.from(value).length`).

## Resolução

SI-03.19, PR #34. O `filename` rejeita caracteres de controle e é limitado a 255 code points, com resposta 400.
