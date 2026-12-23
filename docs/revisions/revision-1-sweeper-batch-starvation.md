# Revisão 1 — O sweeper pode parar de alcançar vídeos realmente travados

- **Revisão:** 1 (`/code-review high main...dev`, 2026-12-23, `dev` em `81ee78e`)
- **Severidade:** important
- **Status:** resolvido
- **Local:** `nestjs-project/src/worker/stuck-videos.sweeper.ts:130`

## Problema

`findStale` sempre pega os 100 registros parados mais antigos por `updated_at`. Os registros que o sweep pula nunca são atualizados e por isso ocupam as mesmas 100 vagas em toda execução. São pulados:

- vídeos cujo job ainda está pendente (linha 130);
- uploads cujo abort falha (linhas 99-105).

## Cenários

- Com 100 ou mais vídeos em `processing` esperando na fila além da janela de processamento, o lote fica cheio só com eles e cada sweep apenas executa `continue`. Um vídeo na posição 101 cujo job sumiu do Redis nunca é republicado enquanto a fila não esvaziar.
- O mesmo acontece com 100 uploads cujo abort falha sempre: uploads abandonados mais recentes nunca são marcados como falha.

## Correção sugerida

Deixar de fora do lote os registros que serão pulados. Opções: paginar por keyset sobre `(updated_at, id)` até esgotar os registros, ou excluir da consulta os vídeos cujo job ainda está pendente.

## Resolução

SI-03.17, PR #28. O sweeper pagina por keyset em `(updated_at, id)` até esgotar os candidatos.
