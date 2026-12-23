import { NoSuchUpload } from '@aws-sdk/client-s3';
import { isNoSuchUploadError } from './storage.errors';

describe('isNoSuchUploadError', () => {
  it('should match the SDK NoSuchUpload error', () => {
    const error = new NoSuchUpload({ message: 'gone', $metadata: {} });

    expect(isNoSuchUploadError(error)).toBe(true);
  });

  it('should match a generic service error named NoSuchUpload', () => {
    const error = Object.assign(new Error('gone'), { name: 'NoSuchUpload' });

    expect(isNoSuchUploadError(error)).toBe(true);
  });

  it('should not match other storage errors', () => {
    const error = Object.assign(new Error('bad part'), { name: 'InvalidPart' });

    expect(isNoSuchUploadError(error)).toBe(false);
    expect(isNoSuchUploadError('NoSuchUpload')).toBe(false);
  });
});
