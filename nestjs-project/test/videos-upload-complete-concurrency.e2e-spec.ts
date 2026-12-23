// Own prefix so the jobs queued here never reach a running video-worker.
// Set before AppModule builds its config: queue.config reads process.env.
process.env.QUEUE_PREFIX = 'test-e2e';

import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { registerConfirmAndLogin } from '../src/test/e2e-auth';
import { putSignedUrl } from '../src/test/signed-put';
import {
  Video,
  VideoFailureReason,
  VideoProcessingStatus,
} from '../src/videos/entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from '../src/videos/videos.constants';

// supertest types the body as any
const bodyOf = (res: request.Response) => res.body as Record<string, unknown>;

const OWNER_EMAIL = 'owner@example.com';
const PASSWORD = 'password123';

/** One small part: the last (and only) part may be under 5 MiB. */
const PART_BYTES = Buffer.alloc(1024, 5);

interface UploadedPart {
  part_number: number;
  etag: string;
}

describe('videos-upload-complete-concurrency', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let processingQueue: Queue;
  let throttlerStorage: ThrottlerStorageService;
  let ownerToken: string;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    storageService = moduleFixture.get(StorageService);
    processingQueue = moduleFixture.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  afterAll(async () => {
    await processingQueue.obliterate({ force: true });
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await processingQueue.obliterate({ force: true });
    throttlerStorage.storage.clear();
    ownerToken = await registerConfirmAndLogin(app, OWNER_EMAIL, PASSWORD);
  });

  const touchedKeys: string[] = [];

  afterEach(async () => {
    jest.restoreAllMocks();
    // Leave neither open uploads nor objects behind in MinIO
    for (const row of await videoRepository.find()) {
      if (row.multipart_upload_id) {
        await storageService.abortMultipartUpload(
          row.storage_key,
          row.multipart_upload_id,
        );
      }
    }
    for (const key of touchedKeys.splice(0)) {
      await storageService.deleteObject(key);
    }
  });

  /** Creates the owner's video and uploads its single part. */
  async function uploadVideo(): Promise<{
    videoId: string;
    row: Video;
    parts: UploadedPart[];
  }> {
    const created = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: 'clip.mp4',
        size_bytes: PART_BYTES.length,
        mime_type: 'video/mp4',
      })
      .expect(201);
    const videoId = bodyOf(created).id as string;

    const signed = await request(app.getHttpServer())
      .post(`/videos/${videoId}/upload/part-urls`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ part_numbers: [1] })
      .expect(200);
    const [{ url }] = bodyOf(signed).parts as { url: string }[];
    const put = await putSignedUrl(url, PART_BYTES);
    expect(put.status).toBe(200);

    const row = await videoRepository.findOneByOrFail({ public_id: videoId });
    touchedKeys.push(row.storage_key);
    return { videoId, row, parts: [{ part_number: 1, etag: put.etag! }] };
  }

  function complete(videoId: string, parts: UploadedPart[]): request.Test {
    return request(app.getHttpServer())
      .post(`/videos/${videoId}/upload/complete`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ parts });
  }

  /**
   * Lets the storage really complete the upload, then changes the row before
   * the service updates it — the window the race happens in.
   */
  function raceAfterStorageComplete(change: () => Promise<unknown>): void {
    jest
      .spyOn(storageService, 'completeMultipartUpload')
      .mockImplementationOnce(async (key, uploadId, parts) => {
        // The once-implementation is already used up: this reaches the real one
        await storageService.completeMultipartUpload(key, uploadId, parts);
        await change();
      });
  }

  // 1. Corridas no completeUpload

  test('abort-concorrente-apaga-objeto-e-retorna-409', async () => {
    const { videoId, row, parts } = await uploadVideo();
    raceAfterStorageComplete(() => videoRepository.delete({ id: row.id }));

    const res = await complete(videoId, parts).expect(409);

    expect(bodyOf(res).error).toBe('INVALID_UPLOAD_STATE');
    expect(await storageService.headObject(`videos/${videoId}`)).toBeNull();
    expect(await processingQueue.getJob(row.id)).toBeUndefined();
  });

  test('sweeper-concorrente-apaga-objeto-e-retorna-409', async () => {
    const { videoId, row, parts } = await uploadVideo();
    raceAfterStorageComplete(() =>
      videoRepository.update(
        { id: row.id },
        {
          processing_status: VideoProcessingStatus.FAILED,
          failure_reason: VideoFailureReason.UPLOAD_ABANDONED,
        },
      ),
    );

    const res = await complete(videoId, parts).expect(409);

    expect(bodyOf(res).error).toBe('INVALID_UPLOAD_STATE');
    expect(await storageService.headObject(`videos/${videoId}`)).toBeNull();
    const after = await videoRepository.findOneByOrFail({ id: row.id });
    expect(after.processing_status).toBe(VideoProcessingStatus.FAILED);
    expect(after.failure_reason).toBe(VideoFailureReason.UPLOAD_ABANDONED);
  });

  test('chamadas-concorrentes-preservam-objeto-e-um-job', async () => {
    const { videoId, row, parts } = await uploadVideo();

    const [first, second] = await Promise.all([
      complete(videoId, parts),
      complete(videoId, parts),
    ]);

    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    const after = await videoRepository.findOneByOrFail({ id: row.id });
    expect(after.processing_status).toBe(VideoProcessingStatus.PROCESSING);
    const counts = await processingQueue.getJobCounts('wait');
    expect(counts.wait).toBe(1);
    expect(await processingQueue.getJob(row.id)).toBeDefined();
    const object = await storageService.headObject(`videos/${videoId}`);
    expect(object?.contentLength).toBe(PART_BYTES.length);
  });

  test('repeticao-em-ready-nao-apaga-objeto', async () => {
    const { videoId, row, parts } = await uploadVideo();
    await complete(videoId, parts).expect(202);
    await videoRepository.update(
      { id: row.id },
      { processing_status: VideoProcessingStatus.READY },
    );

    const res = await complete(videoId, parts).expect(409);

    expect(bodyOf(res).error).toBe('INVALID_UPLOAD_STATE');
    const object = await storageService.headObject(`videos/${videoId}`);
    expect(object?.contentLength).toBe(PART_BYTES.length);
  });

  test('sucesso-limpa-failure-reason', async () => {
    const { videoId, row, parts } = await uploadVideo();
    await videoRepository.update(
      { id: row.id },
      { failure_reason: VideoFailureReason.PROBE_FAILED },
    );

    const res = await complete(videoId, parts).expect(202);

    expect(bodyOf(res).processing_status).toBe('processing');
    const after = await videoRepository.findOneByOrFail({ id: row.id });
    expect(after.failure_reason).toBeNull();
  });
});
