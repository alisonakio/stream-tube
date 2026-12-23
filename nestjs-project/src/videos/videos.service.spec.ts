import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import { StorageService } from '../storage/storage.service';
import type { CreateVideoDto } from './dto/create-video.dto';
import {
  Video,
  VideoProcessingStatus,
  VideoPublicationStatus,
} from './entities/video.entity';
import {
  InvalidUploadStateException,
  PartNumberOutOfRangeException,
  VideoNotFoundException,
} from './exceptions/video.exceptions';
import {
  PUBLIC_ID_MAX_ATTEMPTS,
  UPLOAD_PART_SIZE_BYTES,
  UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
} from './videos.constants';
import { computePartCount, deriveTitle, VideosService } from './videos.service';

const USER_ID = 'user-1';
const CHANNEL_ID = 'channel-1';
const UPLOAD_ID = 'upload-123';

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

describe('VideosService', () => {
  let service: VideosService;
  const videoRepository = {
    create: jest.fn((data: Partial<Video>) => ({ ...data })),
    save: jest.fn<Promise<Video>, [Partial<Video>]>(),
    update: jest.fn(),
    delete: jest.fn(),
    findOne: jest.fn<Promise<Video | null>, [unknown]>(),
  };
  const channelsService = { findByUserId: jest.fn() };
  const storageService = {
    createMultipartUpload: jest.fn(),
    presignUploadPart: jest.fn<
      Promise<string>,
      [string, string, number, number]
    >(),
  };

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
        UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
      );
      expect(storageService.presignUploadPart).toHaveBeenCalledWith(
        STORAGE_KEY,
        UPLOAD_ID,
        2,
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
});
