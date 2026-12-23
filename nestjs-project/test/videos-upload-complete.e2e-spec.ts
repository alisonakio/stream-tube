// Own prefix so the jobs queued here never reach a running video-worker.
// Set before AppModule builds its config: queue.config reads process.env.
process.env.QUEUE_PREFIX = 'test-e2e';

import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { putSignedUrl } from '../src/test/signed-put';
import {
  Video,
  VideoProcessingStatus,
} from '../src/videos/entities/video.entity';
import {
  PROCESS_VIDEO_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../src/videos/videos.constants';

// supertest types the body as any
const bodyOf = (res: request.Response) => res.body as Record<string, unknown>;

const OWNER_EMAIL = 'owner@example.com';
const OTHER_EMAIL = 'other@example.com';
const PASSWORD = 'password123';

/** One small part: the last (and only) part may be under 5 MiB. */
const PART_BYTES = Buffer.alloc(1024, 3);

interface UploadedPart {
  part_number: number;
  etag: string;
}

describe('videos-upload-complete', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let processingQueue: Queue;
  let throttlerStorage: ThrottlerStorageService;
  let ownerToken: string;
  let otherToken: string;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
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
    ownerToken = await registerConfirmAndLogin(OWNER_EMAIL, PASSWORD);
    otherToken = await registerConfirmAndLogin(OTHER_EMAIL, PASSWORD);
  });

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
      await storageService.deleteObject(row.storage_key);
    }
  });

  async function registerConfirmAndLogin(
    email: string,
    password: string,
  ): Promise<string> {
    const mailService = app.get(AuthService)['mailService'];
    let confirmationToken = '';
    jest
      .spyOn(mailService, 'sendConfirmationEmail')
      .mockImplementationOnce((_e: string, _n: string, t: string) => {
        confirmationToken = t;
        return Promise.resolve();
      });
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password })
      .expect(201);
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: confirmationToken })
      .expect(204);
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password })
      .expect(200);
    return bodyOf(res).access_token as string;
  }

  /** Creates the owner's video and uploads its single part. */
  async function uploadVideo(
    declaredSize = PART_BYTES.length,
  ): Promise<{ videoId: string; parts: UploadedPart[] }> {
    const created = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: 'clip.mp4',
        size_bytes: declaredSize,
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

    return { videoId, parts: [{ part_number: 1, etag: put.etag! }] };
  }

  function complete(
    token: string,
    videoId: string,
    parts: unknown,
  ): request.Test {
    return request(app.getHttpServer())
      .post(`/videos/${videoId}/upload/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({ parts });
  }

  async function videoRow(videoId: string): Promise<Video> {
    return videoRepository.findOneByOrFail({ public_id: videoId });
  }

  // 1. Concluir upload e enfileirar processamento

  test('conclui-e-enfileira-job', async () => {
    const { videoId, parts } = await uploadVideo();

    const res = await complete(ownerToken, videoId, parts).expect(202);

    expect(bodyOf(res)).toEqual({
      id: videoId,
      processing_status: 'processing',
    });
    const row = await videoRow(videoId);
    const object = await storageService.headObject(`videos/${videoId}`);
    expect(object?.contentLength).toBe(PART_BYTES.length);
    const job = await processingQueue.getJob(row.id);
    expect(job?.name).toBe(PROCESS_VIDEO_JOB);
    expect(job?.id).toBe(row.id);
    expect(job?.data).toEqual({ videoId: row.id });
    expect(row.multipart_upload_id).toBeNull();
  });

  test('etag-errado-retorna-invalid-upload-parts', async () => {
    const { videoId } = await uploadVideo();

    const res = await complete(ownerToken, videoId, [
      { part_number: 1, etag: '"00000000000000000000000000000000"' },
    ]).expect(400);

    expect(bodyOf(res).error).toBe('INVALID_UPLOAD_PARTS');
    const row = await videoRow(videoId);
    expect(row.processing_status).toBe(VideoProcessingStatus.UPLOADING);
  });

  test('repeticao-em-processing-e-idempotente', async () => {
    const { videoId, parts } = await uploadVideo();
    await complete(ownerToken, videoId, parts).expect(202);

    await complete(ownerToken, videoId, parts).expect(202);

    const counts = await processingQueue.getJobCounts('wait');
    expect(counts.wait).toBe(1);

    await videoRepository.update(
      { public_id: videoId },
      { processing_status: VideoProcessingStatus.READY },
    );
    const ready = await complete(ownerToken, videoId, parts).expect(409);
    expect(bodyOf(ready).error).toBe('INVALID_UPLOAD_STATE');

    await videoRepository.update(
      { public_id: videoId },
      { processing_status: VideoProcessingStatus.FAILED },
    );
    const failed = await complete(ownerToken, videoId, parts).expect(409);
    expect(bodyOf(failed).error).toBe('INVALID_UPLOAD_STATE');
  });

  test('tamanho-divergente-falha-o-video', async () => {
    // Declares one byte more than the part actually sent
    const { videoId, parts } = await uploadVideo(PART_BYTES.length + 1);

    const res = await complete(ownerToken, videoId, parts).expect(400);

    expect(bodyOf(res).error).toBe('UPLOAD_SIZE_MISMATCH');
    expect(await storageService.headObject(`videos/${videoId}`)).toBeNull();
    const row = await videoRow(videoId);
    expect(row.processing_status).toBe(VideoProcessingStatus.FAILED);
    expect(row.failure_reason).toBe('SIZE_MISMATCH');
  });

  test('falha-no-publish-e-recuperada-na-repeticao', async () => {
    const { videoId, parts } = await uploadVideo();
    jest
      .spyOn(processingQueue, 'add')
      .mockRejectedValueOnce(new Error('redis down'));

    const failed = await complete(ownerToken, videoId, parts);
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(
      (await storageService.headObject(`videos/${videoId}`))?.contentLength,
    ).toBe(PART_BYTES.length);

    await complete(ownerToken, videoId, parts).expect(202);

    const row = await videoRow(videoId);
    expect(row.processing_status).toBe(VideoProcessingStatus.PROCESSING);
    expect(await processingQueue.getJob(row.id)).toBeDefined();
  });

  test('nao-dono-recebe-404', async () => {
    const { videoId, parts } = await uploadVideo();

    const res = await complete(otherToken, videoId, parts).expect(404);

    expect(bodyOf(res).error).toBe('VIDEO_NOT_FOUND');
    const row = await videoRow(videoId);
    expect(row.processing_status).toBe(VideoProcessingStatus.UPLOADING);
  });

  test('parts-fora-de-ordem-retornam-400', async () => {
    const { videoId } = await uploadVideo();

    const res = await complete(ownerToken, videoId, [
      { part_number: 2, etag: '"a"' },
      { part_number: 1, etag: '"b"' },
    ]).expect(400);

    expect(bodyOf(res).error).toBe('VALIDATION_ERROR');
  });
});
