export const ALLOWED_VIDEO_MIME_TYPES = ['video/mp4', 'video/webm'] as const;

/** 10 GiB — the largest upload accepted. */
export const MAX_VIDEO_SIZE_BYTES = 10_737_418_240;

/** 16 MiB parts: ~640 parts for 10 GiB, under S3's 10,000-part limit. */
export const UPLOAD_PART_SIZE_BYTES = 16_777_216;

export const VIDEO_FILENAME_MAX_LENGTH = 255;
export const VIDEO_TITLE_MAX_LENGTH = 100;

export const VIDEO_STORAGE_KEY_PREFIX = 'videos/';

export const PUBLIC_ID_MAX_ATTEMPTS = 5;

/** Characters of a video public id: base62 (0-9, A-Z, a-z). */
export const PUBLIC_ID_ALPHABET =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const PUBLIC_ID_LENGTH = 11;

/** Shape of a video public id; anything else is answered as not found. */
export const PUBLIC_ID_PATTERN = new RegExp(
  `^[0-9A-Za-z]{${PUBLIC_ID_LENGTH}}$`,
);

/** Most part URLs signed in one request. */
export const MAX_PART_NUMBERS_PER_REQUEST = 100;

/** Lifetime of a presigned UploadPart URL: one 16 MiB part per URL. */
export const UPLOAD_PART_URL_EXPIRES_IN_SECONDS = 3600;

/** S3 limit on parts in one multipart upload. */
export const MAX_UPLOAD_PARTS = 10_000;

/** BullMQ queue the worker consumes; the name is also the injection token. */
export const VIDEO_PROCESSING_QUEUE = 'video-processing';

/** Job that probes the uploaded file and extracts its thumbnail. */
export const PROCESS_VIDEO_JOB = 'process-video';

/** Tries per processing job before it lands in the failed set. */
export const PROCESS_VIDEO_JOB_ATTEMPTS = 3;

/** First retry delay; BullMQ doubles it on each following attempt. */
export const PROCESS_VIDEO_JOB_BACKOFF_MS = 1000;

/** Options shared by every `process-video` publish; `jobId` is the video id. */
export const PROCESS_VIDEO_JOB_OPTIONS = {
  attempts: PROCESS_VIDEO_JOB_ATTEMPTS,
  backoff: { type: 'exponential', delay: PROCESS_VIDEO_JOB_BACKOFF_MS },
  removeOnComplete: true,
} as const;

/** Repeatable job that cleans up videos stuck in `uploading`/`processing`. */
export const SWEEP_STUCK_VIDEOS_JOB = 'sweep-stuck-videos';
