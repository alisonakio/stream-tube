import { NoSuchUpload } from '@aws-sdk/client-s3';
import {
  describeStorageError,
  isNoSuchUploadError,
  isRejectedPartsError,
} from './storage.errors';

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

describe('isRejectedPartsError', () => {
  it.each([
    'InvalidPart',
    'InvalidPartOrder',
    'EntityTooSmall',
    'NoSuchUpload',
  ])('should match %s', (name) => {
    expect(isRejectedPartsError(Object.assign(new Error('x'), { name }))).toBe(
      true,
    );
  });

  it.each(['InternalError', 'SlowDown', 'TimeoutError', 'AccessDenied'])(
    'should not match %s',
    (name) => {
      expect(
        isRejectedPartsError(Object.assign(new Error('x'), { name })),
      ).toBe(false);
    },
  );

  it('should not match a value that is not an Error', () => {
    expect(isRejectedPartsError('InvalidPart')).toBe(false);
  });
});

describe('describeStorageError', () => {
  it('should include the name, code, HTTP status and message', () => {
    const error = Object.assign(new Error('try again'), {
      name: 'SlowDown',
      Code: 'SlowDown',
      $metadata: { httpStatusCode: 503 },
    });

    expect(describeStorageError(error)).toBe(
      'name=SlowDown code=SlowDown status=503 message=try again',
    );
  });

  it('should skip the code and status when the error has none', () => {
    expect(describeStorageError(new Error('boom'))).toBe(
      'name=Error message=boom',
    );
  });

  it('should stringify a value that is not an Error', () => {
    expect(describeStorageError('boom')).toBe('boom');
  });
});
