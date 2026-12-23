import { DomainException } from '../../common/exceptions/domain.exception';

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class InvalidUploadStateException extends DomainException {
  constructor() {
    super(
      'INVALID_UPLOAD_STATE',
      409,
      'The video is not in a state that allows this upload operation',
    );
  }
}

export class InvalidUploadPartsException extends DomainException {
  constructor() {
    super(
      'INVALID_UPLOAD_PARTS',
      400,
      'The storage rejected the uploaded parts',
    );
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super('VIDEO_NOT_READY', 409, 'The video has not finished processing');
  }
}

export class UploadSizeMismatchException extends DomainException {
  constructor() {
    super(
      'UPLOAD_SIZE_MISMATCH',
      400,
      'The uploaded file size differs from the declared size',
    );
  }
}

/** A requested part number is above the video's part count. */
export class PartNumberOutOfRangeException extends DomainException {
  constructor(partCount: number) {
    super(
      'VALIDATION_ERROR',
      400,
      `part_numbers must be between 1 and ${partCount}`,
    );
  }
}
