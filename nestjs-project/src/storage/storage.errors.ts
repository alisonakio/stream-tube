/**
 * The storage no longer knows the multipart upload: it was completed or
 * aborted before. Checked by name because the SDK does not map this code to
 * its `NoSuchUpload` class for every command.
 */
export function isNoSuchUploadError(error: unknown): boolean {
  return error instanceof Error && error.name === 'NoSuchUpload';
}

/**
 * S3 codes that say the parts or ETags sent to `CompleteMultipartUpload` are
 * wrong: the client cannot fix them by retrying the same call. Checked by
 * name for the same reason as `isNoSuchUploadError`.
 */
const REJECTED_PARTS_ERROR_NAMES = new Set([
  'InvalidPart',
  'InvalidPartOrder',
  'EntityTooSmall',
  'NoSuchUpload',
]);

/** The storage refused the parts themselves (as opposed to failing to answer). */
export function isRejectedPartsError(error: unknown): boolean {
  return error instanceof Error && REJECTED_PARTS_ERROR_NAMES.has(error.name);
}

/** Name, S3 code, HTTP status and message of a storage error, for the logs. */
export function describeStorageError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { Code: code, $metadata: metadata } = error as Error & {
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return [
    `name=${error.name}`,
    code && `code=${code}`,
    metadata?.httpStatusCode && `status=${metadata.httpStatusCode}`,
    `message=${error.message}`,
  ]
    .filter(Boolean)
    .join(' ');
}
