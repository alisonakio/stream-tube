export const ALLOWED_VIDEO_MIME_TYPES = ['video/mp4', 'video/webm'] as const;

/** 10 GiB — the largest upload accepted. */
export const MAX_VIDEO_SIZE_BYTES = 10_737_418_240;

/** 16 MiB parts: ~640 parts for 10 GiB, under S3's 10,000-part limit. */
export const UPLOAD_PART_SIZE_BYTES = 16_777_216;

export const VIDEO_FILENAME_MAX_LENGTH = 255;
export const VIDEO_TITLE_MAX_LENGTH = 100;

export const VIDEO_STORAGE_KEY_PREFIX = 'videos/';

export const PUBLIC_ID_MAX_ATTEMPTS = 5;
