/** ffprobe could not read the uploaded object; retried, then `PROBE_FAILED`. */
export class ProbeFailedError extends Error {
  constructor(cause: unknown) {
    super('ffprobe could not read the video', { cause });
    this.name = 'ProbeFailedError';
  }
}

/** The frame could not be extracted or uploaded; retried, then `THUMBNAIL_FAILED`. */
export class ThumbnailFailedError extends Error {
  constructor(cause: unknown) {
    super('Thumbnail could not be generated', { cause });
    this.name = 'ThumbnailFailedError';
  }
}
