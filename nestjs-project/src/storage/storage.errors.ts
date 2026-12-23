/**
 * The storage no longer knows the multipart upload: it was completed or
 * aborted before. Checked by name because the SDK does not map this code to
 * its `NoSuchUpload` class for every command.
 */
export function isNoSuchUploadError(error: unknown): boolean {
  return error instanceof Error && error.name === 'NoSuchUpload';
}
