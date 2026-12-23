export const ALLOWED_VIDEO_MIME_TYPES = ['video/mp4', 'video/webm'] as const;

/** 10 GiB — the largest upload accepted. */
export const MAX_VIDEO_SIZE_BYTES = 10_737_418_240;

/** 16 MiB parts: ~640 parts for 10 GiB, under S3's 10,000-part limit. */
export const UPLOAD_PART_SIZE_BYTES = 16_777_216;

export const VIDEO_FILENAME_MAX_LENGTH = 255;
export const VIDEO_TITLE_MAX_LENGTH = 100;

export const VIDEO_STORAGE_KEY_PREFIX = 'videos/';

export const PUBLIC_ID_MAX_ATTEMPTS = 5;

/** Shape of a video public id; anything else is answered as not found. */
export const PUBLIC_ID_PATTERN = /^[0-9A-Za-z]{11}$/;

/** Most part URLs signed in one request. */
export const MAX_PART_NUMBERS_PER_REQUEST = 100;

/** Lifetime of a presigned UploadPart URL: one 16 MiB part per URL. */
export const UPLOAD_PART_URL_EXPIRES_IN_SECONDS = 3600;
