import { ListMultipartUploadsCommand, S3Client } from '@aws-sdk/client-s3';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { type Queue, Worker } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import {
  Video,
  VideoFailureReason,
  VideoProcessingStatus,
} from '../videos/entities/video.entity';
import { generatePublicId } from '../videos/public-id.util';
import {
  PROCESS_VIDEO_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../videos/videos.constants';
import type { ProcessVideoJobData } from '../videos/video-processing.queue';
import { StuckVideosSweeper } from './stuck-videos.sweeper';
import { createRawS3Client } from '../test/raw-s3-client';
import { SWEEP_BATCH_SIZE } from './worker.constants';

/** Own prefix so these jobs never reach a running video-worker. */
const TEST_QUEUE_PREFIX = 'test-stuck-videos-sweeper';

/** Past both default windows (24h upload, 60 min processing). */
const STALE_AGE = '25 hours';
/** Inside both default windows. */
const RECENT_AGE = '5 minutes';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('StuckVideosSweeper (integration)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let processingQueue: Queue<ProcessVideoJobData>;
  let sweeper: StuckVideosSweeper;
  let rawClient: S3Client;
  let bucket: string;
  const openUploads: { key: string; uploadId: string }[] = [];
  const storedObjects: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, queueConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video]),
        BullModule.forRoot({
          connection: {
            host: process.env.REDIS_HOST,
            port: Number(process.env.REDIS_PORT),
          },
          prefix: TEST_QUEUE_PREFIX,
        }),
        BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE }),
        StorageModule,
      ],
      providers: [StuckVideosSweeper],
    }).compile();

    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    storageService = module.get(StorageService);
    processingQueue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    sweeper = module.get(StuckVideosSweeper);

    const config = storageConfig();
    bucket = config.bucket;
    rawClient = createRawS3Client(config);
  }, 30000);

  afterAll(async () => {
    await processingQueue.obliterate({ force: true });
    rawClient.destroy();
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await processingQueue.obliterate({ force: true });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const key of storedObjects.splice(0)) {
      await storageService.deleteObject(key);
    }
    for (const { key, uploadId } of openUploads.splice(0)) {
      try {
        await storageService.abortMultipartUpload(key, uploadId);
      } catch {
        // Already aborted by the sweep
      }
    }
  });

  let userCounter = 0;
  async function createVideo(
    status: VideoProcessingStatus,
    age: string,
    options: { withUpload?: boolean } = {},
  ): Promise<Video> {
    const n = ++userCounter;
    const user = await dataSource.getRepository(User).save({
      email: `sweeper_${n}@example.com`,
      password: 'hashed',
    });
    const channel = await dataSource.getRepository(Channel).save({
      name: `sweeper${n}`,
      nickname: `sweeper_${n}`,
      user_id: user.id,
    });
    const publicId = generatePublicId();
    const storageKey = `videos/${publicId}`;
    let uploadId: string | null = null;
    if (options.withUpload) {
      uploadId = await storageService.createMultipartUpload(
        storageKey,
        'video/mp4',
      );
      openUploads.push({ key: storageKey, uploadId });
    }
    const video = await videoRepository.save({
      public_id: publicId,
      channel_id: channel.id,
      title: 'Fixture',
      original_filename: 'fixture.mp4',
      declared_size_bytes: '1024',
      declared_mime_type: 'video/mp4',
      processing_status: status,
      storage_key: storageKey,
      multipart_upload_id: uploadId,
    });
    // The windows stay at their real size; the row is made old instead
    await dataSource.query(
      `UPDATE videos SET updated_at = now() - $2::interval WHERE id = $1`,
      [video.id, age],
    );
    return videoRepository.findOneByOrFail({ id: video.id });
  }

  async function openUploadIds(key: string): Promise<string[]> {
    const { Uploads } = await rawClient.send(
      new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: key }),
    );
    return (Uploads ?? []).map((upload) => upload.UploadId!);
  }

  /** Puts the video's processing job in the failed set, as BullMQ would. */
  async function failProcessingJob(videoId: string): Promise<void> {
    await processingQueue.add(
      PROCESS_VIDEO_JOB,
      { videoId },
      { jobId: videoId, attempts: 1 },
    );
    const worker = new Worker(VIDEO_PROCESSING_QUEUE, null, {
      connection: {
        host: process.env.REDIS_HOST,
        port: Number(process.env.REDIS_PORT),
      },
      prefix: TEST_QUEUE_PREFIX,
      autorun: false,
    });
    try {
      const token = 'sweeper-test';
      const job = await worker.getNextJob(token);
      await job.moveToFailed(new Error('ffprobe crashed'), token);
    } finally {
      await worker.close();
    }
  }

  /** Stores the video's object and thumbnail, as a completed upload would. */
  async function storeFiles(video: Video): Promise<string[]> {
    const keys = [video.storage_key, `thumbnails/${video.public_id}.jpg`];
    for (const key of keys) {
      await storageService.putObject(key, Buffer.from('bytes'), 'video/mp4');
      storedObjects.push(key);
    }
    return keys;
  }

  async function existingKeys(keys: string[]): Promise<string[]> {
    const found: string[] = [];
    for (const key of keys) {
      if (await storageService.headObject(key)) found.push(key);
    }
    return found;
  }

  describe('failed cleanup', () => {
    it('should delete the object and the thumbnail on PROCESSING_TIMEOUT', async () => {
      const video = await createVideo(
        VideoProcessingStatus.PROCESSING,
        STALE_AGE,
      );
      const keys = await storeFiles(video);
      await failProcessingJob(video.id);

      await sweeper.sweep();

      const row = await videoRepository.findOneByOrFail({ id: video.id });
      expect(row.failure_reason).toBe(VideoFailureReason.PROCESSING_TIMEOUT);
      expect(await existingKeys(keys)).toEqual([]);
    });

    it('should delete a completed object on UPLOAD_ABANDONED', async () => {
      // Completed in the storage, but the status never left `uploading`
      const video = await createVideo(
        VideoProcessingStatus.UPLOADING,
        STALE_AGE,
      );
      const keys = await storeFiles(video);

      await sweeper.sweep();

      const row = await videoRepository.findOneByOrFail({ id: video.id });
      expect(row.failure_reason).toBe(VideoFailureReason.UPLOAD_ABANDONED);
      expect(await existingKeys(keys)).toEqual([]);
    });

    it('should only abort the multipart upload on UPLOAD_ABANDONED without an object', async () => {
      const video = await createVideo(
        VideoProcessingStatus.UPLOADING,
        STALE_AGE,
        { withUpload: true },
      );
      const deleteSpy = jest.spyOn(storageService, 'deleteObject');

      await sweeper.sweep();

      expect(await openUploadIds(video.storage_key)).toEqual([]);
      expect(deleteSpy).not.toHaveBeenCalled();
    });

    it('should keep the object of an upload completed before the sweep update', async () => {
      const video = await createVideo(
        VideoProcessingStatus.UPLOADING,
        STALE_AGE,
        { withUpload: true },
      );
      const keys = await storeFiles(video);
      // The nested call runs the real method: Jest consumed the "once" already
      jest
        .spyOn(storageService, 'abortMultipartUpload')
        .mockImplementationOnce(async (key: string, uploadId: string) => {
          await storageService.abortMultipartUpload(key, uploadId);
          // completeUpload wins the race and takes the video on
          await videoRepository.update(
            { id: video.id },
            { processing_status: VideoProcessingStatus.PROCESSING },
          );
        });

      await sweeper.sweep();

      const row = await videoRepository.findOneByOrFail({ id: video.id });
      expect(row.processing_status).toBe(VideoProcessingStatus.PROCESSING);
      expect(await existingKeys(keys)).toEqual(keys);
    });

    it('should keep the files of a processing video that turns ready before the sweep update', async () => {
      const video = await createVideo(
        VideoProcessingStatus.PROCESSING,
        STALE_AGE,
      );
      const keys = await storeFiles(video);
      await failProcessingJob(video.id);
      jest
        .spyOn(processingQueue, 'getJobState')
        .mockImplementationOnce(async (jobId: string) => {
          const state = await processingQueue.getJobState(jobId);
          // The processor finishes the video meanwhile
          await videoRepository.update(
            { id: video.id },
            { processing_status: VideoProcessingStatus.READY },
          );
          return state;
        });

      await sweeper.sweep();

      const row = await videoRepository.findOneByOrFail({ id: video.id });
      expect(row.processing_status).toBe(VideoProcessingStatus.READY);
      expect(await existingKeys(keys)).toEqual(keys);
    });
  });

  it('should fail an abandoned upload and abort its multipart upload', async () => {
    const video = await createVideo(
      VideoProcessingStatus.UPLOADING,
      STALE_AGE,
      {
        withUpload: true,
      },
    );
    expect(await openUploadIds(video.storage_key)).toContain(
      video.multipart_upload_id,
    );

    await sweeper.sweep();

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.processing_status).toBe(VideoProcessingStatus.FAILED);
    expect(row.failure_reason).toBe(VideoFailureReason.UPLOAD_ABANDONED);
    expect(row.multipart_upload_id).toBeNull();
    expect(await openUploadIds(video.storage_key)).toEqual([]);
  });

  it('should re-publish a stuck processing video that has no job', async () => {
    const video = await createVideo(
      VideoProcessingStatus.PROCESSING,
      STALE_AGE,
    );

    await sweeper.sweep();

    const job = await processingQueue.getJob(video.id);
    expect(job?.name).toBe(PROCESS_VIDEO_JOB);
    expect(job?.data).toEqual({ videoId: video.id });
    expect(await job?.getState()).toBe('waiting');
    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.processing_status).toBe(VideoProcessingStatus.PROCESSING);
  });

  it('should fail a stuck processing video whose job is in the failed set', async () => {
    const video = await createVideo(
      VideoProcessingStatus.PROCESSING,
      STALE_AGE,
    );
    await failProcessingJob(video.id);

    await sweeper.sweep();

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.processing_status).toBe(VideoProcessingStatus.FAILED);
    expect(row.failure_reason).toBe(VideoFailureReason.PROCESSING_TIMEOUT);
  });

  it('should leave a stuck processing video alone while its job is still waiting', async () => {
    const video = await createVideo(
      VideoProcessingStatus.PROCESSING,
      STALE_AGE,
    );
    await processingQueue.add(
      PROCESS_VIDEO_JOB,
      { videoId: video.id },
      { jobId: video.id },
    );

    await sweeper.sweep();

    expect(await processingQueue.getJobCounts('wait', 'failed')).toEqual({
      wait: 1,
      failed: 0,
    });
    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.processing_status).toBe(VideoProcessingStatus.PROCESSING);
    expect(row.updated_at).toEqual(video.updated_at);
  });

  it('should not touch videos inside the windows or already ready/failed', async () => {
    const recentUpload = await createVideo(
      VideoProcessingStatus.UPLOADING,
      RECENT_AGE,
      { withUpload: true },
    );
    const recentProcessing = await createVideo(
      VideoProcessingStatus.PROCESSING,
      RECENT_AGE,
    );
    const oldReady = await createVideo(VideoProcessingStatus.READY, STALE_AGE);
    const oldFailed = await createVideo(
      VideoProcessingStatus.FAILED,
      STALE_AGE,
    );

    await sweeper.sweep();

    for (const before of [
      recentUpload,
      recentProcessing,
      oldReady,
      oldFailed,
    ]) {
      const after = await videoRepository.findOneByOrFail({ id: before.id });
      expect(after.processing_status).toBe(before.processing_status);
      expect(after.failure_reason).toBeNull();
      expect(after.updated_at).toEqual(before.updated_at);
    }
    expect(await openUploadIds(recentUpload.storage_key)).toEqual([
      recentUpload.multipart_upload_id,
    ]);
    expect(await processingQueue.getJobCounts('wait')).toEqual({ wait: 0 });
  });

  it('should reach the same final state when it runs twice in a row', async () => {
    const abandoned = await createVideo(
      VideoProcessingStatus.UPLOADING,
      STALE_AGE,
      { withUpload: true },
    );
    const orphaned = await createVideo(
      VideoProcessingStatus.PROCESSING,
      STALE_AGE,
    );
    const timedOut = await createVideo(
      VideoProcessingStatus.PROCESSING,
      STALE_AGE,
    );
    await failProcessingJob(timedOut.id);

    await sweeper.sweep();
    const afterFirst = await videoRepository.find({ order: { id: 'ASC' } });
    await sweeper.sweep();
    const afterSecond = await videoRepository.find({ order: { id: 'ASC' } });

    expect(afterSecond).toEqual(afterFirst);
    expect(
      afterSecond.map((v) => [v.id, v.processing_status, v.failure_reason]),
    ).toEqual(
      expect.arrayContaining([
        [
          abandoned.id,
          VideoProcessingStatus.FAILED,
          VideoFailureReason.UPLOAD_ABANDONED,
        ],
        [orphaned.id, VideoProcessingStatus.PROCESSING, null],
        [
          timedOut.id,
          VideoProcessingStatus.FAILED,
          VideoFailureReason.PROCESSING_TIMEOUT,
        ],
      ]),
    );
    expect(await processingQueue.getJobCounts('wait')).toEqual({ wait: 1 });
  });

  describe('keyset paging', () => {
    /**
     * A full page of skipped candidates, all with the same `updated_at` so
     * the `id` tiebreaker is what moves the cursor inside them.
     */
    async function createSkippedPage(
      status: VideoProcessingStatus,
    ): Promise<Video[]> {
      const n = ++userCounter;
      const user = await dataSource.getRepository(User).save({
        email: `sweeper_${n}@example.com`,
        password: 'hashed',
      });
      const channel = await dataSource.getRepository(Channel).save({
        name: `sweeper${n}`,
        nickname: `sweeper_${n}`,
        user_id: user.id,
      });
      const videos = await videoRepository.save(
        Array.from({ length: SWEEP_BATCH_SIZE }, () => {
          const publicId = generatePublicId();
          return videoRepository.create({
            public_id: publicId,
            channel_id: channel.id,
            title: 'Fixture',
            original_filename: 'fixture.mp4',
            declared_size_bytes: '1024',
            declared_mime_type: 'video/mp4',
            processing_status: status,
            storage_key: `videos/${publicId}`,
            multipart_upload_id:
              status === VideoProcessingStatus.UPLOADING
                ? `fake-upload-${publicId}`
                : null,
          });
        }),
      );
      // Older than the single candidate each test adds after them
      await dataSource.query(
        `UPDATE videos SET updated_at = now() - interval '26 hours' WHERE channel_id = $1`,
        [channel.id],
      );
      return videos;
    }

    it('should re-publish a stuck processing video behind a full page of pending jobs', async () => {
      const pending = await createSkippedPage(VideoProcessingStatus.PROCESSING);
      await processingQueue.addBulk(
        pending.map((video) => ({
          name: PROCESS_VIDEO_JOB,
          data: { videoId: video.id },
          opts: { jobId: video.id },
        })),
      );
      const orphaned = await createVideo(
        VideoProcessingStatus.PROCESSING,
        STALE_AGE,
      );

      await sweeper.sweep();

      const job = await processingQueue.getJob(orphaned.id);
      expect(job?.data).toEqual({ videoId: orphaned.id });
      expect(await job?.getState()).toBe('waiting');
      expect(await processingQueue.getJobCounts('wait')).toEqual({
        wait: SWEEP_BATCH_SIZE + 1,
      });
    });

    it('should fail an abandoned upload behind a full page of failing aborts', async () => {
      await createSkippedPage(VideoProcessingStatus.UPLOADING);
      // Only the page carries an upload id, so only its aborts hit the spy
      const abort = jest
        .spyOn(storageService, 'abortMultipartUpload')
        .mockRejectedValue(
          Object.assign(new Error('storage down'), {
            name: 'ServiceUnavailable',
          }),
        );
      const abandoned = await createVideo(
        VideoProcessingStatus.UPLOADING,
        STALE_AGE,
      );

      await sweeper.sweep();

      expect(abort).toHaveBeenCalledTimes(SWEEP_BATCH_SIZE);
      const row = await videoRepository.findOneByOrFail({ id: abandoned.id });
      expect(row.processing_status).toBe(VideoProcessingStatus.FAILED);
      expect(row.failure_reason).toBe(VideoFailureReason.UPLOAD_ABANDONED);
      expect(
        await videoRepository.countBy({
          processing_status: VideoProcessingStatus.UPLOADING,
        }),
      ).toBe(SWEEP_BATCH_SIZE);
    });

    it('should reach the same final state when it pages twice in a row', async () => {
      const pending = await createSkippedPage(VideoProcessingStatus.PROCESSING);
      await processingQueue.addBulk(
        pending.map((video) => ({
          name: PROCESS_VIDEO_JOB,
          data: { videoId: video.id },
          opts: { jobId: video.id },
        })),
      );
      await createVideo(VideoProcessingStatus.PROCESSING, STALE_AGE);

      await sweeper.sweep();
      const afterFirst = await videoRepository.find({ order: { id: 'ASC' } });
      await sweeper.sweep();
      const afterSecond = await videoRepository.find({ order: { id: 'ASC' } });

      expect(afterSecond).toEqual(afterFirst);
      expect(await processingQueue.getJobCounts('wait')).toEqual({
        wait: SWEEP_BATCH_SIZE + 1,
      });
    });
  });
});
