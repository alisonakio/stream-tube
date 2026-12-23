/** Width of the generated thumbnail; the height follows the aspect ratio. */
export const THUMBNAIL_WIDTH_PX = 1280;

export const THUMBNAIL_KEY_PREFIX = 'thumbnails/';

export const THUMBNAIL_CONTENT_TYPE = 'image/jpeg';

/** The thumbnail frame sits at this fraction of the duration… */
export const THUMBNAIL_POSITION_RATIO = 0.1;

/** …but never later than this many seconds into the video. */
export const THUMBNAIL_MAX_POSITION_SECONDS = 10;

/** Videos shorter than this get their first frame as thumbnail. */
export const THUMBNAIL_MIN_DURATION_SECONDS = 1;

/**
 * Demuxers allowed on user uploads. Playlist formats (HLS, concat…) would make
 * ffmpeg fetch whatever URLs the file lists (SSRF). `jpeg_pipe` follows no
 * URL and lets the generated thumbnail be probed.
 */
export const INPUT_FORMAT_WHITELIST = 'mov,matroska,jpeg_pipe';

/** ffprobe reads only the headers it needs over HTTP Range. */
export const FFPROBE_TIMEOUT_MS = 60_000;

/** ffmpeg seeks and decodes a single frame. */
export const FFMPEG_TIMEOUT_MS = 120_000;

/**
 * Expiry of the internal URL ffprobe/ffmpeg read the upload from. Each
 * attempt signs its own, so it only has to outlast one probe plus one frame
 * extraction; it does not follow `S3_URL_TTL_SECONDS`, which is for playback.
 */
export const WORKER_PRESIGN_TTL_SECONDS = 900;

/** How often the stuck-state sweep runs. */
export const SWEEP_INTERVAL_MS = 15 * 60_000;

/** Page size of the sweep queries; one run pages until no candidate is left. */
export const SWEEP_BATCH_SIZE = 100;

/** Finished sweep jobs kept in Redis for inspection. */
export const SWEEP_JOBS_KEPT = 10;
