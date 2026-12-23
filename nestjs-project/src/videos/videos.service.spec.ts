import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import storageConfig from '../config/storage.config';
import {
  type CompletedPart,
  type PresignGetOptions,
  StorageService,
} from '../storage/storage.service';
import type { CreateVideoDto } from './dto/create-video.dto';
import {
  Video,
  VideoFailureReason,
  VideoProcessingStatus,
  VideoPublicationStatus,
} from './entities/video.entity';
import {
  InvalidUploadPartsException,
  InvalidUploadStateException,
  PartNumberOutOfRangeException,
  UploadSizeMismatchException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './exceptions/video.exceptions';
import {
  PROCESS_VIDEO_JOB,
  PUBLIC_ID_MAX_ATTEMPTS,
  UPLOAD_PART_SIZE_BYTES,
  UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
  VIDEO_PROCESSING_QUEUE,
} from './videos.constants';
import {
  buildAttachmentDisposition,
  computePartCount,
  deriveTitle,
  VideosService,
} from './videos.service';

const USER_ID = 'user-1';
const CHANNEL_ID = 'channel-1';
const UPLOAD_ID = 'upload-123';
const URL_TTL_SECONDS = 900;

function uniqueViolation(column: string): QueryFailedError {
  const err = new QueryFailedError('INSERT', [], new Error('duplicate key'));
  Object.assign(err, {
    code: '23505',
    detail: `Key (${column})=(abc) already exists.`,
  });
  return err;
}

const PUBLIC_ID = 'aB3dE5gH7jK';
const STORAGE_KEY = `videos/${PUBLIC_ID}`;

function buildVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: 'video-uuid',
    public_id: PUBLIC_ID,
    channel_id: CHANNEL_ID,
    storage_key: STORAGE_KEY,
    original_filename: 'clip.mp4',
    multipart_upload_id: UPLOAD_ID,
    // 50 MiB → 4 parts of 16 MiB
    declared_size_bytes: '52428800',
    processing_status: VideoProcessingStatus.UPLOADING,
    publication_status: VideoPublicationStatus.DRAFT,
    ...overrides,
  } as Video;
}

function buildDto(overrides: Partial<CreateVideoDto> = {}): CreateVideoDto {
  return {
    filename: 'Minhas férias.mp4',
    size_bytes: 52_428_800,
    mime_type: 'video/mp4',
    ...overrides,
  };
}

describe('deriveTitle', () => {
  it('should drop the extension', () => {
    expect(deriveTitle('Minhas férias.mp4')).toBe('Minhas férias');
  });

  it('should drop only the last extension', () => {
    expect(deriveTitle('clip.final.webm')).toBe('clip.final');
  });

  it('should keep a name with no extension', () => {
    expect(deriveTitle('my video')).toBe('my video');
  });

  it('should keep a dotfile name as is', () => {
    expect(deriveTitle('.hidden')).toBe('.hidden');
  });

  it('should truncate to 100 characters', () => {
    expect(deriveTitle(`${'a'.repeat(150)}.mp4`)).toBe('a'.repeat(100));
  });

  it('should not split a character outside the BMP when truncating', () => {
    const title = deriveTitle(`${'a'.repeat(99)}🎬🎬.mp4`);

    expect(Array.from(title)).toHaveLength(100);
    expect(title.endsWith('🎬')).toBe(true);
  });
});

describe('computePartCount', () => {
  it('should round up a partial last part', () => {
    expect(computePartCount(52_428_800)).toBe(4);
  });

  it('should count exact multiples without an extra part', () => {
    expect(computePartCount(UPLOAD_PART_SIZE_BYTES * 2)).toBe(2);
  });

  it('should need one part for a file smaller than a part', () => {
    expect(computePartCount(1)).toBe(1);
  });

  it('should need 640 parts for 10 GiB', () => {
    expect(computePartCount(10_737_418_240)).toBe(640);
  });
});

describe('buildAttachmentDisposition', () => {
  it('should keep a plain ASCII name in both parameters', () => {
    expect(buildAttachmentDisposition('clip.mp4')).toBe(
      `attachment; filename="clip.mp4"; filename*=UTF-8''clip.mp4`,
    );
  });

  it('should strip quotes and accents from the fallback and percent-encode filename*', () => {
    expect(buildAttachmentDisposition('Minhas "férias".mp4')).toBe(
      `attachment; filename="Minhas ferias.mp4"; filename*=UTF-8''Minhas%20%22f%C3%A9rias%22.mp4`,
    );
  });

  it('should keep slashes, backslashes and control characters out of the fallback', () => {
    const header = buildAttachmentDisposition('a/b\\c\u0007d.mp4');
    const fallback = /filename="([^"]*)"/.exec(header)?.[1];

    expect(fallback).toBe('a_bc_d.mp4');
  });

  it('should percent-encode the characters RFC 5987 leaves out of attr-char', () => {
    expect(buildAttachmentDisposition("it's (final)*.mp4")).toContain(
      `filename*=UTF-8''it%27s%20%28final%29%2A.mp4`,
    );
  });

  it('should fall back to a generic name when nothing ASCII is left', () => {
    expect(buildAttachmentDisposition('""')).toContain('filename="video"');
  });
});

describe('VideosService', () => {
  let service: VideosService;
  const videoRepository = {
    create: jest.fn((data: Partial<Video>) => ({ ...data })),
    save: jest.fn<Promise<Video>, [Partial<Video>]>(),
    update: jest.fn(),
    delete: jest.fn(),
    findOne: jest.fn<Promise<Video | null>, [unknown]>(),
    manager: { transaction: jest.fn() },
  };
  /** The repository bound to the transaction's EntityManager. */
  const txRepository = { delete: jest.fn() };
  const channelsService = { findByUserId: jest.fn() };
  const storageService = {
    createMultipartUpload: jest.fn(),
    presignUploadPart: jest.fn<
      Promise<string>,
      [string, string, number, number, number]
    >(),
    completeMultipartUpload: jest.fn<
      Promise<void>,
      [string, string, CompletedPart[]]
    >(),
    headObject: jest.fn(),
    deleteObject: jest.fn(),
    abortMultipartUpload: jest.fn<Promise<void>, [string, string]>(),
    presignGet: jest.fn<Promise<string>, [string, PresignGetOptions]>(),
  };
  const processingQueue = { add: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    videoRepository.save.mockImplementation((v: Partial<Video>) =>
      Promise.resolve({
        ...v,
        id: 'video-uuid',
        processing_status: VideoProcessingStatus.UPLOADING,
        publication_status: VideoPublicationStatus.DRAFT,
      } as Video),
    );
    channelsService.findByUserId.mockResolvedValue({ id: CHANNEL_ID });
    storageService.createMultipartUpload.mockResolvedValue(UPLOAD_ID);

    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: ChannelsService, useValue: channelsService },
        { provide: StorageService, useValue: storageService },
        {
          provide: getQueueToken(VIDEO_PROCESSING_QUEUE),
          useValue: processingQueue,
        },
        {
          provide: storageConfig.KEY,
          useValue: { urlTtlSeconds: URL_TTL_SECONDS },
        },
      ],
    }).compile();

    service = module.get(VideosService);
  });

  describe('initiateUpload', () => {
    it('should open the multipart upload on the key derived from public_id', async () => {
      const result = await service.initiateUpload(USER_ID, buildDto());

      const saved = videoRepository.save.mock.calls[0][0];
      expect(storageService.createMultipartUpload).toHaveBeenCalledWith(
        `videos/${saved.public_id}`,
        'video/mp4',
      );
      expect(videoRepository.update).toHaveBeenCalledWith('video-uuid', {
        multipart_upload_id: UPLOAD_ID,
      });
      expect(result).toEqual({
        id: saved.public_id,
        title: 'Minhas férias',
        processing_status: VideoProcessingStatus.UPLOADING,
        publication_status: VideoPublicationStatus.DRAFT,
        part_size_bytes: UPLOAD_PART_SIZE_BYTES,
        part_count: 4,
      });
    });

    it('should retry with a new public_id when the unique constraint collides', async () => {
      videoRepository.save.mockRejectedValueOnce(uniqueViolation('public_id'));

      const result = await service.initiateUpload(USER_ID, buildDto());

      expect(videoRepository.save).toHaveBeenCalledTimes(2);
      const first = videoRepository.save.mock.calls[0][0];
      const second = videoRepository.save.mock.calls[1][0];
      expect(second.public_id).not.toBe(first.public_id);
      expect(second.storage_key).toBe(`videos/${second.public_id}`);
      expect(result.id).toBe(second.public_id);
    });

    it('should give up after the maximum number of collisions', async () => {
      videoRepository.save.mockRejectedValue(uniqueViolation('public_id'));

      await expect(service.initiateUpload(USER_ID, buildDto())).rejects.toThrow(
        /unique public_id/,
      );
      expect(videoRepository.save).toHaveBeenCalledTimes(
        PUBLIC_ID_MAX_ATTEMPTS,
      );
      expect(storageService.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('should not retry on a unique violation of another column', async () => {
      const err = uniqueViolation('other_column');
      videoRepository.save.mockRejectedValueOnce(err);

      await expect(service.initiateUpload(USER_ID, buildDto())).rejects.toBe(
        err,
      );
      expect(videoRepository.save).toHaveBeenCalledTimes(1);
    });

    it('should fail without writing when the user has no channel', async () => {
      channelsService.findByUserId.mockResolvedValue(null);

      await expect(service.initiateUpload(USER_ID, buildDto())).rejects.toThrow(
        /No channel/,
      );
      expect(videoRepository.save).not.toHaveBeenCalled();
    });

    describe('when it fails after opening the multipart upload', () => {
      const saveFailure = new Error('update failed');

      beforeEach(() => {
        videoRepository.update.mockRejectedValueOnce(saveFailure);
      });

      it('should abort the multipart upload and rethrow the original error', async () => {
        storageService.abortMultipartUpload.mockResolvedValueOnce(undefined);

        await expect(service.initiateUpload(USER_ID, buildDto())).rejects.toBe(
          saveFailure,
        );

        const saved = videoRepository.save.mock.calls[0][0];
        expect(storageService.abortMultipartUpload).toHaveBeenCalledWith(
          `videos/${saved.public_id}`,
          UPLOAD_ID,
        );
        expect(videoRepository.delete).toHaveBeenCalledWith('video-uuid');
      });

      it('should rethrow the original error when the abort also fails', async () => {
        const loggerError = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        storageService.abortMultipartUpload.mockRejectedValueOnce(
          new Error('abort failed'),
        );

        await expect(service.initiateUpload(USER_ID, buildDto())).rejects.toBe(
          saveFailure,
        );

        expect(loggerError).toHaveBeenCalledWith(
          expect.stringContaining('Failed to abort orphaned multipart upload'),
        );
        expect(videoRepository.delete).toHaveBeenCalledWith('video-uuid');
        loggerError.mockRestore();
      });

      it('should rethrow the original error when deleting the draft also fails', async () => {
        const loggerError = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        storageService.abortMultipartUpload.mockResolvedValueOnce(undefined);
        videoRepository.delete.mockRejectedValueOnce(
          new Error('delete failed'),
        );

        await expect(service.initiateUpload(USER_ID, buildDto())).rejects.toBe(
          saveFailure,
        );

        expect(loggerError).toHaveBeenCalledWith(
          expect.stringContaining('Failed to delete orphaned draft video'),
        );
        loggerError.mockRestore();
      });
    });

    it('should not abort when it fails before opening the multipart upload', async () => {
      const storageFailure = new Error('storage down');
      storageService.createMultipartUpload.mockRejectedValueOnce(
        storageFailure,
      );

      await expect(service.initiateUpload(USER_ID, buildDto())).rejects.toBe(
        storageFailure,
      );

      expect(storageService.abortMultipartUpload).not.toHaveBeenCalled();
      expect(videoRepository.delete).toHaveBeenCalledWith('video-uuid');
    });
  });

  describe('findOwnedOrFail', () => {
    it('should look the video up by public id scoped to the caller', async () => {
      const video = buildVideo();
      videoRepository.findOne.mockResolvedValue(video);

      const result = await service.findOwnedOrFail(USER_ID, PUBLIC_ID);

      expect(result).toBe(video);
      expect(videoRepository.findOne).toHaveBeenCalledWith({
        where: { public_id: PUBLIC_ID, channel: { user_id: USER_ID } },
      });
    });

    it('should throw VideoNotFoundException when the caller does not own the video', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        service.findOwnedOrFail('other-user', PUBLIC_ID),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it.each(['short', 'aB3dE5gH7jK1', 'aB3dE5gH7j-', "aB3dE5'H7jK"])(
      'should throw VideoNotFoundException for the malformed id %p without querying',
      async (publicId) => {
        await expect(
          service.findOwnedOrFail(USER_ID, publicId),
        ).rejects.toThrow(VideoNotFoundException);
        expect(videoRepository.findOne).not.toHaveBeenCalled();
      },
    );
  });

  describe('signUploadParts', () => {
    beforeEach(() => {
      storageService.presignUploadPart.mockImplementation(
        (_key, _uploadId, partNumber) =>
          Promise.resolve(`https://storage.test/part-${partNumber}`),
      );
    });

    it('should presign one URL per requested part on the video upload', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());

      const result = await service.signUploadParts(USER_ID, PUBLIC_ID, [1, 2]);

      expect(result).toEqual({
        parts: [
          { part_number: 1, url: 'https://storage.test/part-1' },
          { part_number: 2, url: 'https://storage.test/part-2' },
        ],
        expires_in: UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
      });
      expect(storageService.presignUploadPart).toHaveBeenCalledWith(
        STORAGE_KEY,
        UPLOAD_ID,
        1,
        UPLOAD_PART_SIZE_BYTES,
        UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
      );
      expect(storageService.presignUploadPart).toHaveBeenCalledWith(
        STORAGE_KEY,
        UPLOAD_ID,
        2,
        UPLOAD_PART_SIZE_BYTES,
        UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
      );
    });

    it('should accept the last part number', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());

      const result = await service.signUploadParts(USER_ID, PUBLIC_ID, [4]);

      expect(result.parts).toEqual([
        { part_number: 4, url: 'https://storage.test/part-4' },
      ]);
    });

    it.each([
      ['the remainder for the last part', 52_428_800, 4, 2_097_152],
      ['the whole file for a single part', 1_234, 1, 1_234],
      [
        'a full last part for an exact multiple',
        2 * UPLOAD_PART_SIZE_BYTES,
        2,
        UPLOAD_PART_SIZE_BYTES,
      ],
    ])('should sign %s', async (_case, sizeBytes, partNumber, expectedSize) => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({ declared_size_bytes: String(sizeBytes) }),
      );

      await service.signUploadParts(USER_ID, PUBLIC_ID, [partNumber]);

      expect(storageService.presignUploadPart).toHaveBeenCalledWith(
        STORAGE_KEY,
        UPLOAD_ID,
        partNumber,
        expectedSize,
        UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
      );
    });

    it('should throw VideoNotFoundException for a non-owner without signing', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        service.signUploadParts('other-user', PUBLIC_ID, [1]),
      ).rejects.toThrow(VideoNotFoundException);
      expect(storageService.presignUploadPart).not.toHaveBeenCalled();
    });

    it.each([
      VideoProcessingStatus.PROCESSING,
      VideoProcessingStatus.READY,
      VideoProcessingStatus.FAILED,
    ])(
      'should throw InvalidUploadStateException when the video is %s',
      async (status) => {
        videoRepository.findOne.mockResolvedValue(
          buildVideo({ processing_status: status }),
        );

        await expect(
          service.signUploadParts(USER_ID, PUBLIC_ID, [1]),
        ).rejects.toThrow(InvalidUploadStateException);
        expect(storageService.presignUploadPart).not.toHaveBeenCalled();
      },
    );

    it('should throw PartNumberOutOfRangeException (400) above part_count without signing any part', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());

      const call = service.signUploadParts(USER_ID, PUBLIC_ID, [1, 5]);

      await expect(call).rejects.toThrow(PartNumberOutOfRangeException);
      await expect(call).rejects.toMatchObject({
        httpStatus: 400,
        errorCode: 'VALIDATION_ERROR',
      });
      expect(storageService.presignUploadPart).not.toHaveBeenCalled();
    });

    it('should fail loudly when an uploading video has no upload id', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({ multipart_upload_id: null }),
      );

      await expect(
        service.signUploadParts(USER_ID, PUBLIC_ID, [1]),
      ).rejects.toThrow('without an upload id');
      expect(storageService.presignUploadPart).not.toHaveBeenCalled();
    });
  });

  describe('completeUpload', () => {
    const PARTS: CompletedPart[] = [
      { partNumber: 1, etag: '"etag-1"' },
      { partNumber: 2, etag: '"etag-2"' },
    ];
    const DECLARED_SIZE = 52_428_800;
    const STILL_UPLOADING = {
      id: 'video-uuid',
      processing_status: VideoProcessingStatus.UPLOADING,
    };

    function noSuchUpload(): Error {
      return Object.assign(new Error('gone'), { name: 'NoSuchUpload' });
    }

    beforeEach(() => {
      storageService.completeMultipartUpload.mockResolvedValue(undefined);
      storageService.headObject.mockResolvedValue({
        contentLength: DECLARED_SIZE,
      });
      storageService.deleteObject.mockResolvedValue(undefined);
      processingQueue.add.mockResolvedValue({ id: 'video-uuid' });
      videoRepository.update.mockResolvedValue({ affected: 1 });
    });

    it('should complete the upload, flip to processing and queue a deduplicated job', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());

      const result = await service.completeUpload(USER_ID, PUBLIC_ID, PARTS);

      expect(result).toEqual({
        id: PUBLIC_ID,
        processing_status: VideoProcessingStatus.PROCESSING,
      });
      expect(storageService.completeMultipartUpload).toHaveBeenCalledWith(
        STORAGE_KEY,
        UPLOAD_ID,
        PARTS,
      );
      expect(videoRepository.update).toHaveBeenCalledWith(STILL_UPLOADING, {
        processing_status: VideoProcessingStatus.PROCESSING,
        failure_reason: null,
        multipart_upload_id: null,
      });
      expect(processingQueue.add).toHaveBeenCalledWith(
        PROCESS_VIDEO_JOB,
        { videoId: 'video-uuid' },
        expect.objectContaining({
          jobId: 'video-uuid',
          attempts: expect.any(Number) as number,
          backoff: expect.objectContaining({ type: 'exponential' }) as object,
          removeOnComplete: true,
        }),
      );
    });

    it('should queue the job only after the status update', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());

      await service.completeUpload(USER_ID, PUBLIC_ID, PARTS);

      expect(videoRepository.update.mock.invocationCallOrder[0]).toBeLessThan(
        processingQueue.add.mock.invocationCallOrder[0],
      );
    });

    it('should leave the video processing when the job publish fails', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());
      processingQueue.add.mockRejectedValueOnce(new Error('redis down'));

      await expect(
        service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
      ).rejects.toThrow('redis down');
      // The row is already processing: a repeat call re-publishes the job
      expect(videoRepository.update).toHaveBeenCalledTimes(1);
    });

    it('should only re-publish the job when the video is already processing', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({
          processing_status: VideoProcessingStatus.PROCESSING,
          multipart_upload_id: null,
        }),
      );

      const result = await service.completeUpload(USER_ID, PUBLIC_ID, PARTS);

      expect(result.processing_status).toBe(VideoProcessingStatus.PROCESSING);
      expect(processingQueue.add).toHaveBeenCalledWith(
        PROCESS_VIDEO_JOB,
        { videoId: 'video-uuid' },
        expect.objectContaining({ jobId: 'video-uuid' }),
      );
      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it.each([VideoProcessingStatus.READY, VideoProcessingStatus.FAILED])(
      'should reject a %s video with InvalidUploadStateException',
      async (status) => {
        videoRepository.findOne.mockResolvedValue(
          buildVideo({ processing_status: status, multipart_upload_id: null }),
        );

        await expect(
          service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
        ).rejects.toBeInstanceOf(InvalidUploadStateException);
        expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
        expect(processingQueue.add).not.toHaveBeenCalled();
      },
    );

    it('should go on when the storage lost the upload but the object is there', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());
      storageService.completeMultipartUpload.mockRejectedValue(noSuchUpload());

      const result = await service.completeUpload(USER_ID, PUBLIC_ID, PARTS);

      expect(result.processing_status).toBe(VideoProcessingStatus.PROCESSING);
      expect(videoRepository.update).toHaveBeenCalledWith(STILL_UPLOADING, {
        processing_status: VideoProcessingStatus.PROCESSING,
        failure_reason: null,
        multipart_upload_id: null,
      });
      expect(processingQueue.add).toHaveBeenCalled();
    });

    it('should throw InvalidUploadPartsException when the upload is gone and no object exists', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());
      storageService.completeMultipartUpload.mockRejectedValue(noSuchUpload());
      storageService.headObject.mockResolvedValue(null);

      await expect(
        service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
      ).rejects.toBeInstanceOf(InvalidUploadPartsException);
      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it.each(['InvalidPart', 'InvalidPartOrder', 'EntityTooSmall'])(
      'should map %s to InvalidUploadPartsException and keep the video uploading',
      async (name) => {
        videoRepository.findOne.mockResolvedValue(buildVideo());
        storageService.completeMultipartUpload.mockRejectedValue(
          Object.assign(new Error('bad part'), { name }),
        );

        await expect(
          service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
        ).rejects.toBeInstanceOf(InvalidUploadPartsException);
        expect(storageService.headObject).not.toHaveBeenCalled();
        expect(videoRepository.update).not.toHaveBeenCalled();
        expect(processingQueue.add).not.toHaveBeenCalled();
      },
    );

    it.each(['InternalError', 'SlowDown', 'TimeoutError', 'AccessDenied'])(
      'should rethrow %s so the client can retry, keeping the video uploading',
      async (name) => {
        const failure = Object.assign(new Error('storage down'), {
          name,
          $metadata: { httpStatusCode: 503 },
        });
        videoRepository.findOne.mockResolvedValue(buildVideo());
        storageService.completeMultipartUpload.mockRejectedValue(failure);

        await expect(
          service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
        ).rejects.toBe(failure);
        expect(storageService.headObject).not.toHaveBeenCalled();
        expect(videoRepository.update).not.toHaveBeenCalled();
        expect(processingQueue.add).not.toHaveBeenCalled();
      },
    );

    it('should delete the object and fail the video when the size differs', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());
      storageService.headObject.mockResolvedValue({
        contentLength: DECLARED_SIZE - 1,
      });

      await expect(
        service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
      ).rejects.toBeInstanceOf(UploadSizeMismatchException);
      expect(storageService.deleteObject).toHaveBeenCalledWith(STORAGE_KEY);
      expect(videoRepository.update).toHaveBeenCalledWith(STILL_UPLOADING, {
        processing_status: VideoProcessingStatus.FAILED,
        failure_reason: VideoFailureReason.SIZE_MISMATCH,
        multipart_upload_id: null,
      });
      expect(processingQueue.add).not.toHaveBeenCalled();
    });

    describe('when the guarded update misses the row', () => {
      beforeEach(() => {
        videoRepository.update.mockResolvedValue({ affected: 0 });
      });

      it('should delete the completed object and throw InvalidUploadStateException when an abort removed the row', async () => {
        videoRepository.findOne
          .mockResolvedValueOnce(buildVideo())
          .mockResolvedValueOnce(null);

        await expect(
          service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
        ).rejects.toBeInstanceOf(InvalidUploadStateException);
        expect(videoRepository.findOne).toHaveBeenLastCalledWith({
          where: { id: 'video-uuid' },
        });
        expect(storageService.deleteObject).toHaveBeenCalledWith(STORAGE_KEY);
        expect(processingQueue.add).not.toHaveBeenCalled();
      });

      it('should delete the completed object and throw InvalidUploadStateException when the sweep failed the video', async () => {
        videoRepository.findOne
          .mockResolvedValueOnce(buildVideo())
          .mockResolvedValueOnce(
            buildVideo({
              processing_status: VideoProcessingStatus.FAILED,
              failure_reason: VideoFailureReason.UPLOAD_ABANDONED,
              multipart_upload_id: null,
            }),
          );

        await expect(
          service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
        ).rejects.toBeInstanceOf(InvalidUploadStateException);
        expect(storageService.deleteObject).toHaveBeenCalledWith(STORAGE_KEY);
        expect(processingQueue.add).not.toHaveBeenCalled();
      });

      it('should keep the object and re-publish the job when a concurrent complete already moved it to processing', async () => {
        videoRepository.findOne
          .mockResolvedValueOnce(buildVideo())
          .mockResolvedValueOnce(
            buildVideo({
              processing_status: VideoProcessingStatus.PROCESSING,
              multipart_upload_id: null,
            }),
          );

        const result = await service.completeUpload(USER_ID, PUBLIC_ID, PARTS);

        expect(result).toEqual({
          id: PUBLIC_ID,
          processing_status: VideoProcessingStatus.PROCESSING,
        });
        expect(storageService.deleteObject).not.toHaveBeenCalled();
        expect(processingQueue.add).toHaveBeenCalledTimes(1);
        expect(processingQueue.add).toHaveBeenCalledWith(
          PROCESS_VIDEO_JOB,
          { videoId: 'video-uuid' },
          expect.objectContaining({ jobId: 'video-uuid' }),
        );
      });

      it('should keep the object and throw InvalidUploadStateException when the video is already ready', async () => {
        videoRepository.findOne
          .mockResolvedValueOnce(buildVideo())
          .mockResolvedValueOnce(
            buildVideo({
              processing_status: VideoProcessingStatus.READY,
              multipart_upload_id: null,
            }),
          );

        await expect(
          service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
        ).rejects.toBeInstanceOf(InvalidUploadStateException);
        expect(storageService.deleteObject).not.toHaveBeenCalled();
        expect(processingQueue.add).not.toHaveBeenCalled();
      });

      it('should fail loudly when the re-read still finds the video uploading', async () => {
        videoRepository.findOne.mockResolvedValue(buildVideo());

        await expect(
          service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
        ).rejects.toThrow('still uploading');
        expect(storageService.deleteObject).not.toHaveBeenCalled();
        expect(processingQueue.add).not.toHaveBeenCalled();
      });

      it('should still throw UploadSizeMismatchException without re-reading when the size differs', async () => {
        videoRepository.findOne.mockResolvedValue(buildVideo());
        storageService.headObject.mockResolvedValue({
          contentLength: DECLARED_SIZE - 1,
        });

        await expect(
          service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
        ).rejects.toBeInstanceOf(UploadSizeMismatchException);
        expect(storageService.deleteObject).toHaveBeenCalledWith(STORAGE_KEY);
        expect(videoRepository.findOne).toHaveBeenCalledTimes(1);
      });
    });

    it('should throw VideoNotFoundException for a video the caller does not own', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
    });

    it('should fail loudly when an uploading video has no upload id', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({ multipart_upload_id: null }),
      );

      await expect(
        service.completeUpload(USER_ID, PUBLIC_ID, PARTS),
      ).rejects.toThrow('without an upload id');
      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
    });
  });

  describe('abortUpload', () => {
    const noSuchUpload = Object.assign(new Error('gone'), {
      name: 'NoSuchUpload',
    });

    beforeEach(() => {
      storageService.abortMultipartUpload.mockResolvedValue(undefined);
      storageService.deleteObject.mockResolvedValue(undefined);
      txRepository.delete.mockResolvedValue({ affected: 1 });
      videoRepository.manager.transaction.mockImplementation(
        (run: (manager: unknown) => Promise<void>) =>
          run({ getRepository: () => txRepository }),
      );
    });

    describe.each([
      ['succeeds', () => Promise.resolve()],
      ['answers NoSuchUpload', () => Promise.reject(noSuchUpload)],
    ])('when the storage abort %s', (_case, abortInStorage) => {
      beforeEach(() => {
        videoRepository.findOne.mockResolvedValue(buildVideo());
        storageService.abortMultipartUpload.mockImplementation(abortInStorage);
      });

      it('should delete the row and then the object in one transaction', async () => {
        await service.abortUpload(USER_ID, PUBLIC_ID);

        expect(storageService.abortMultipartUpload).toHaveBeenCalledWith(
          STORAGE_KEY,
          UPLOAD_ID,
        );
        expect(videoRepository.manager.transaction).toHaveBeenCalledTimes(1);
        expect(txRepository.delete).toHaveBeenCalledWith({
          id: 'video-uuid',
          processing_status: VideoProcessingStatus.UPLOADING,
        });
        expect(storageService.deleteObject).toHaveBeenCalledWith(STORAGE_KEY);
        const [abortOrder] =
          storageService.abortMultipartUpload.mock.invocationCallOrder;
        const [rowOrder] = txRepository.delete.mock.invocationCallOrder;
        const [objectOrder] =
          storageService.deleteObject.mock.invocationCallOrder;
        expect(abortOrder).toBeLessThan(rowOrder);
        expect(rowOrder).toBeLessThan(objectOrder);
      });

      it('should answer INVALID_UPLOAD_STATE and keep the object when the video left uploading', async () => {
        txRepository.delete.mockResolvedValue({ affected: 0 });

        await expect(
          service.abortUpload(USER_ID, PUBLIC_ID),
        ).rejects.toBeInstanceOf(InvalidUploadStateException);
        expect(storageService.deleteObject).not.toHaveBeenCalled();
      });

      it('should fail the transaction when the object cannot be deleted', async () => {
        const failure = new Error('storage down');
        storageService.deleteObject.mockRejectedValue(failure);

        // Rejecting from inside the callback is what rolls the row delete back
        await expect(service.abortUpload(USER_ID, PUBLIC_ID)).rejects.toBe(
          failure,
        );
      });
    });

    it.each([
      VideoProcessingStatus.PROCESSING,
      VideoProcessingStatus.READY,
      VideoProcessingStatus.FAILED,
    ])(
      'should reject a %s video with INVALID_UPLOAD_STATE and touch nothing',
      async (status) => {
        videoRepository.findOne.mockResolvedValue(
          buildVideo({ processing_status: status }),
        );

        await expect(
          service.abortUpload(USER_ID, PUBLIC_ID),
        ).rejects.toBeInstanceOf(InvalidUploadStateException);
        expect(storageService.abortMultipartUpload).not.toHaveBeenCalled();
        expect(videoRepository.manager.transaction).not.toHaveBeenCalled();
      },
    );

    it('should answer VIDEO_NOT_FOUND for a video the caller does not own', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        service.abortUpload(USER_ID, PUBLIC_ID),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      expect(storageService.abortMultipartUpload).not.toHaveBeenCalled();
      expect(videoRepository.manager.transaction).not.toHaveBeenCalled();
    });

    it('should keep the row and the object when the storage fails to abort', async () => {
      videoRepository.findOne.mockResolvedValue(buildVideo());
      const failure = new Error('storage down');
      storageService.abortMultipartUpload.mockRejectedValue(failure);

      await expect(service.abortUpload(USER_ID, PUBLIC_ID)).rejects.toBe(
        failure,
      );
      expect(videoRepository.manager.transaction).not.toHaveBeenCalled();
      expect(storageService.deleteObject).not.toHaveBeenCalled();
    });

    it('should fail loudly when an uploading video has no upload id', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({ multipart_upload_id: null }),
      );

      await expect(service.abortUpload(USER_ID, PUBLIC_ID)).rejects.toThrow(
        'without an upload id',
      );
      expect(videoRepository.manager.transaction).not.toHaveBeenCalled();
    });
  });

  describe.each([
    [
      'getStreamUrl',
      (svc: VideosService) => svc.getStreamUrl(USER_ID, PUBLIC_ID),
    ],
    [
      'getDownloadUrl',
      (svc: VideosService) => svc.getDownloadUrl(USER_ID, PUBLIC_ID),
    ],
  ])('%s', (_name, call) => {
    it.each([
      VideoProcessingStatus.UPLOADING,
      VideoProcessingStatus.PROCESSING,
      VideoProcessingStatus.FAILED,
    ])(
      'should throw VideoNotReadyException for a %s video without signing',
      async (status) => {
        videoRepository.findOne.mockResolvedValue(
          buildVideo({ processing_status: status }),
        );

        await expect(call(service)).rejects.toThrow(VideoNotReadyException);
        expect(storageService.presignGet).not.toHaveBeenCalled();
      },
    );

    it('should throw VideoNotFoundException when the caller does not own the video', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(call(service)).rejects.toThrow(VideoNotFoundException);
      expect(storageService.presignGet).not.toHaveBeenCalled();
    });

    it('should report an expiry one TTL after signing, on the public endpoint', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-22T12:00:00.000Z') });
      try {
        videoRepository.findOne.mockResolvedValue(
          buildVideo({ processing_status: VideoProcessingStatus.READY }),
        );
        storageService.presignGet.mockResolvedValue('https://storage.test/get');

        const result = await call(service);

        expect(result).toEqual({
          url: 'https://storage.test/get',
          expires_at: '2026-12-22T12:15:00.000Z',
        });
        expect(storageService.presignGet).toHaveBeenCalledWith(
          STORAGE_KEY,
          expect.objectContaining({ public: true, expiresIn: URL_TTL_SECONDS }),
        );
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('getStreamUrl', () => {
    it('should sign without a Content-Disposition override', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({
          processing_status: VideoProcessingStatus.READY,
          original_filename: 'Minhas "férias".mp4',
        }),
      );
      storageService.presignGet.mockResolvedValue('https://storage.test/get');

      await service.getStreamUrl(USER_ID, PUBLIC_ID);

      const [, options] = storageService.presignGet.mock.calls[0];
      expect(options.contentDisposition).toBeUndefined();
    });
  });

  describe('getDownloadUrl', () => {
    it('should sign an attachment disposition with the original file name', async () => {
      videoRepository.findOne.mockResolvedValue(
        buildVideo({
          processing_status: VideoProcessingStatus.READY,
          original_filename: 'Minhas "férias".mp4',
        }),
      );
      storageService.presignGet.mockResolvedValue('https://storage.test/get');

      await service.getDownloadUrl(USER_ID, PUBLIC_ID);

      const [, options] = storageService.presignGet.mock.calls[0];
      expect(options.contentDisposition).toBe(
        `attachment; filename="Minhas ferias.mp4"; filename*=UTF-8''Minhas%20%22f%C3%A9rias%22.mp4`,
      );
    });
  });
});
