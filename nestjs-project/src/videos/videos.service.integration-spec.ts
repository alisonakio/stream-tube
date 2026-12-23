import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { putSignedUrl } from '../test/signed-put';
import { User } from '../users/entities/user.entity';
import type { CreateVideoDto } from './dto/create-video.dto';
import {
  Video,
  VideoProcessingStatus,
  VideoPublicationStatus,
} from './entities/video.entity';
import { InvalidUploadStateException } from './exceptions/video.exceptions';
import { PROCESS_VIDEO_JOB, VIDEO_PROCESSING_QUEUE } from './videos.constants';
import { VideosModule } from './videos.module';
import type { ProcessVideoJobData } from './video-processing.queue';
import { VideosService } from './videos.service';

/** Own prefix so these jobs never reach a running video-worker. */
const TEST_QUEUE_PREFIX = 'test-videos-integration';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideosService (integration)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let videosService: VideosService;
  let storageService: StorageService;
  let videoRepository: Repository<Video>;
  let processingQueue: Queue<ProcessVideoJobData>;
  const openUploads: { key: string; uploadId: string }[] = [];
  const storedObjects: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        BullModule.forRoot({
          connection: {
            host: process.env.REDIS_HOST,
            port: Number(process.env.REDIS_PORT),
          },
          prefix: TEST_QUEUE_PREFIX,
        }),
        VideosModule,
      ],
    }).compile();

    dataSource = module.get(DataSource);
    videosService = module.get(VideosService);
    storageService = module.get(StorageService);
    videoRepository = dataSource.getRepository(Video);
    processingQueue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
  }, 30000);

  afterAll(async () => {
    await processingQueue.obliterate({ force: true });
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await processingQueue.obliterate({ force: true });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    // Abort what the tests opened so MinIO does not keep orphaned uploads
    for (const { key, uploadId } of openUploads.splice(0)) {
      await storageService.abortMultipartUpload(key, uploadId);
    }
    for (const key of storedObjects.splice(0)) {
      await storageService.deleteObject(key);
    }
  });

  let userCounter = 0;
  async function createUserWithChannel(): Promise<{
    user: User;
    channel: Channel;
  }> {
    const n = ++userCounter;
    const user = await dataSource.getRepository(User).save({
      email: `videos_svc_${n}@example.com`,
      password: 'hashed',
    });
    const channel = await dataSource.getRepository(Channel).save({
      name: `videos${n}`,
      nickname: `videos_svc_${n}`,
      user_id: user.id,
    });
    return { user, channel };
  }

  const dto: CreateVideoDto = {
    filename: 'Minhas férias.mp4',
    size_bytes: 52_428_800,
    mime_type: 'video/mp4',
  };

  describe('initiateUpload', () => {
    it('persists an uploading draft in the user channel with an open multipart upload', async () => {
      const { user, channel } = await createUserWithChannel();

      const result = await videosService.initiateUpload(user.id, dto);

      const row = await videoRepository.findOneByOrFail({
        public_id: result.id,
      });
      expect(row.channel_id).toBe(channel.id);
      expect(row.title).toBe('Minhas férias');
      expect(row.original_filename).toBe(dto.filename);
      expect(row.declared_size_bytes).toBe(String(dto.size_bytes));
      expect(row.declared_mime_type).toBe(dto.mime_type);
      expect(row.processing_status).toBe(VideoProcessingStatus.UPLOADING);
      expect(row.publication_status).toBe(VideoPublicationStatus.DRAFT);
      expect(row.storage_key).toBe(`videos/${result.id}`);
      expect(row.multipart_upload_id).toEqual(expect.any(String));

      // The upload exists in MinIO: aborting an unknown id fails NoSuchUpload
      await expect(
        storageService.abortMultipartUpload(
          row.storage_key,
          row.multipart_upload_id!,
        ),
      ).resolves.toBeUndefined();
    });

    it('returns the response shape with the part split', async () => {
      const { user } = await createUserWithChannel();

      const result = await videosService.initiateUpload(user.id, dto);

      expect(result).toEqual({
        id: expect.stringMatching(/^[0-9A-Za-z]{11}$/) as unknown,
        title: 'Minhas férias',
        processing_status: VideoProcessingStatus.UPLOADING,
        publication_status: VideoPublicationStatus.DRAFT,
        part_size_bytes: 16_777_216,
        part_count: 4,
      });
      const row = await videoRepository.findOneByOrFail({
        public_id: result.id,
      });
      openUploads.push({
        key: row.storage_key,
        uploadId: row.multipart_upload_id!,
      });
    });

    it('deletes the draft when the storage refuses to open the upload', async () => {
      const { user } = await createUserWithChannel();
      jest
        .spyOn(storageService, 'createMultipartUpload')
        .mockRejectedValueOnce(new Error('storage down'));

      await expect(videosService.initiateUpload(user.id, dto)).rejects.toThrow(
        'storage down',
      );

      expect(await videoRepository.count()).toBe(0);
    });

    it('fails without writing when the user has no channel', async () => {
      const user = await dataSource.getRepository(User).save({
        email: 'no_channel@example.com',
        password: 'hashed',
      });

      await expect(videosService.initiateUpload(user.id, dto)).rejects.toThrow(
        /No channel/,
      );

      expect(await videoRepository.count()).toBe(0);
    });
  });

  describe('completeUpload', () => {
    const PART_BYTES = Buffer.alloc(1024, 7);
    const smallDto: CreateVideoDto = {
      filename: 'clip.mp4',
      size_bytes: PART_BYTES.length,
      mime_type: 'video/mp4',
    };

    it('closes the upload, flips the row to processing and queues the job', async () => {
      const { user } = await createUserWithChannel();
      const { id: publicId } = await videosService.initiateUpload(
        user.id,
        smallDto,
      );
      const {
        parts: [{ url }],
      } = await videosService.signUploadParts(user.id, publicId, [1]);
      const put = await putSignedUrl(url, PART_BYTES);
      expect(put.status).toBe(200);
      const row = await videoRepository.findOneByOrFail({
        public_id: publicId,
      });
      storedObjects.push(row.storage_key);

      const result = await videosService.completeUpload(user.id, publicId, [
        { partNumber: 1, etag: put.etag! },
      ]);

      expect(result).toEqual({
        id: publicId,
        processing_status: VideoProcessingStatus.PROCESSING,
      });
      const object = await storageService.headObject(row.storage_key);
      expect(object?.contentLength).toBe(PART_BYTES.length);
      const updated = await videoRepository.findOneByOrFail({ id: row.id });
      expect(updated.processing_status).toBe(VideoProcessingStatus.PROCESSING);
      expect(updated.multipart_upload_id).toBeNull();
      const job = await processingQueue.getJob(row.id);
      expect(job?.name).toBe(PROCESS_VIDEO_JOB);
      expect(job?.data).toEqual({ videoId: row.id });
      expect(job?.opts.attempts).toBeGreaterThan(1);
      expect(job?.opts.backoff).toEqual(
        expect.objectContaining({ type: 'exponential' }),
      );
    });

    it('keeps a single job when the call is repeated while processing', async () => {
      const { user } = await createUserWithChannel();
      const { id: publicId } = await videosService.initiateUpload(
        user.id,
        smallDto,
      );
      const {
        parts: [{ url }],
      } = await videosService.signUploadParts(user.id, publicId, [1]);
      const put = await putSignedUrl(url, PART_BYTES);
      const row = await videoRepository.findOneByOrFail({
        public_id: publicId,
      });
      storedObjects.push(row.storage_key);
      const parts = [{ partNumber: 1, etag: put.etag! }];

      await videosService.completeUpload(user.id, publicId, parts);
      await videosService.completeUpload(user.id, publicId, parts);

      const counts = await processingQueue.getJobCounts('wait');
      expect(counts.wait).toBe(1);
    });

    async function uploadSinglePart(): Promise<{
      userId: string;
      publicId: string;
      row: Video;
      parts: { partNumber: number; etag: string }[];
    }> {
      const { user } = await createUserWithChannel();
      const { id: publicId } = await videosService.initiateUpload(
        user.id,
        smallDto,
      );
      const {
        parts: [{ url }],
      } = await videosService.signUploadParts(user.id, publicId, [1]);
      const put = await putSignedUrl(url, PART_BYTES);
      expect(put.status).toBe(200);
      const row = await videoRepository.findOneByOrFail({
        public_id: publicId,
      });
      storedObjects.push(row.storage_key);
      return {
        userId: user.id,
        publicId,
        row,
        parts: [{ partNumber: 1, etag: put.etag! }],
      };
    }

    it('deletes the completed object and rejects when an abort removes the row in between', async () => {
      const { userId, publicId, row, parts } = await uploadSinglePart();
      jest
        .spyOn(storageService, 'completeMultipartUpload')
        .mockImplementationOnce(async (key, uploadId, parts) => {
          // The once-implementation is already used up: this reaches the real one
          await storageService.completeMultipartUpload(key, uploadId, parts);
          // A concurrent DELETE /videos/:id/upload lands right here
          await videoRepository.delete({ id: row.id });
        });

      await expect(
        videosService.completeUpload(userId, publicId, parts),
      ).rejects.toBeInstanceOf(InvalidUploadStateException);

      expect(await storageService.headObject(row.storage_key)).toBeNull();
      expect(await processingQueue.getJob(row.id)).toBeUndefined();
    });

    it('removes the row and the object when aborting an upload the storage already completed', async () => {
      const { userId, publicId, row, parts } = await uploadSinglePart();
      // A complete that reached the storage but never got to the database
      await storageService.completeMultipartUpload(
        row.storage_key,
        row.multipart_upload_id!,
        parts,
      );
      expect(await storageService.headObject(row.storage_key)).not.toBeNull();

      await videosService.abortUpload(userId, publicId);

      expect(await videoRepository.findOneBy({ id: row.id })).toBeNull();
      expect(await storageService.headObject(row.storage_key)).toBeNull();
    });

    it('keeps the object and a single job when two calls complete concurrently', async () => {
      const { userId, publicId, row, parts } = await uploadSinglePart();

      const results = await Promise.all([
        videosService.completeUpload(userId, publicId, parts),
        videosService.completeUpload(userId, publicId, parts),
      ]);

      for (const result of results) {
        expect(result.processing_status).toBe(VideoProcessingStatus.PROCESSING);
      }
      const updated = await videoRepository.findOneByOrFail({ id: row.id });
      expect(updated.processing_status).toBe(VideoProcessingStatus.PROCESSING);
      const counts = await processingQueue.getJobCounts('wait');
      expect(counts.wait).toBe(1);
      const object = await storageService.headObject(row.storage_key);
      expect(object?.contentLength).toBe(PART_BYTES.length);
    });
  });
});
