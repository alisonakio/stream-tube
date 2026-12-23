---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-23T12:43:55Z"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-23T12:43:04Z"
issues:
  - id: AMB-1
    status: resolved
    summary: "Draft pre-registration: which fields the draft video gets at upload start"
    resolved_by: clarification
  - id: AMB-2
    status: resolved
    summary: "Processing: which metadata fields beyond duration are extracted and persisted"
    resolved_by: clarification
  - id: AMB-3
    status: resolved
    summary: "Thumbnail: which frame is captured and the output format/size"
    resolved_by: clarification
  - id: MD-1
    status: resolved
    summary: "No TD on accepted upload formats/codecs vs progressive playback of original"
    resolved_by: phase-03-videos/TD-07
  - id: AMB-4
    status: resolved
    summary: "completeUpload guard miss deletes object even when video already processing"
    resolved_by: phase-03-videos/TD-10
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None._ _(no UI scope for this phase — `## UI Inventory` absent)_

## Resolved Issues

- **MD-1** _(resolved_by phase-03-videos/TD-07)_ — No TD on accepted upload formats/codecs vs progressive playback of original. Closed by the TD-07 revision of 2026-12-22 (via `/decide`): allowlist MP4 (H.264+AAC) / WebM (VP8/VP9+Opus/Vorbis), MIME check at upload initiation, ffprobe re-check in the worker with non-allowlisted → `failed` via TD-11's unrecoverable path, no remux.
- **AMB-1** _(resolved_by clarification)_ — Draft pre-registration: which fields the draft video gets at upload start. Answer: `title` = original file name without extension (truncated to the column limit); `description` = null; `channel` = the uploader's channel (one per user, from Phase 02); persist `original_filename`, `declared_size_bytes` and `declared_mime_type` (the MIME already checked against the TD-07 allowlist).
- **AMB-2** _(resolved_by clarification)_ — Processing: which metadata fields beyond duration are extracted and persisted. Answer: technical set from ffprobe — `duration_seconds` (decimal, 3 places), `width`, `height`, `video_codec`, `audio_codec` (nullable), `container`, `bitrate` (bps), `size_bytes` (real object size in storage).
- **AMB-3** _(resolved_by clarification)_ — Thumbnail: which frame is captured and the output format/size. Answer: frame at 10% of duration capped at 10s (frame 0 when duration < 1s); JPEG, 1280px wide, aspect preserved; storage key `thumbnails/{videoId}.jpg`.
- **AMB-4** _(resolved_by phase-03-videos/TD-10)_ — completeUpload guard miss deletes object even when video already processing. Fechado com uma nova revisão de 2026-12-23 no TD-10: com `affected === 0`, o vídeo é relido; linha ausente (abort) ou `failed` (sweeper) → apaga o objeto completado e lança `InvalidUploadStateException`; `processing` → não apaga, re-publica o job (deduplicado por `jobId`) e responde 202; `ready` → não apaga e lança `InvalidUploadStateException`.
