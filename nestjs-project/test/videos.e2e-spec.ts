// Own prefix: the worker started below consumes only this suite's jobs, never
// the ones other suites leave under `test-e2e` nor a running video-worker's.
// Set before the modules build their config: queue.config reads process.env.
process.env.QUEUE_PREFIX = 'test-e2e-flow';

import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { getSignedUrl } from '../src/test/signed-get';
import { putSignedUrl } from '../src/test/signed-put';
import {
  Video,
  VideoProcessingStatus,
} from '../src/videos/entities/video.entity';
import {
  UPLOAD_PART_SIZE_BYTES,
  VIDEO_PROCESSING_QUEUE,
} from '../src/videos/videos.constants';
import { WorkerModule } from '../src/worker/worker.module';

const execFileAsync = promisify(execFile);

// supertest types the body as any
const bodyOf = (res: request.Response) => res.body as Record<string, unknown>;

const OWNER_EMAIL = 'owner@example.com';
const PASSWORD = 'password123';
const FIXTURE_DURATION_SECONDS = 3;
/** Covers the worker's retries with backoff (1 s + 2 s) on the failure path. */
const PROCESSING_DEADLINE_MS = 60_000;
const POLL_INTERVAL_MS = 500;

/**
 * MP4 (H.264 + AAC) above one 16 MiB part: lossless-encoded noise does not
 * compress, so a few seconds are enough for two parts.
 */
async function generateTwoPartMp4(): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'videos-e2e-'));
  try {
    const path = join(dir, 'sample.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=gray:size=480x270:rate=25:duration=${FIXTURE_DURATION_SECONDS},noise=alls=100:allf=t`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${FIXTURE_DURATION_SECONDS}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-qp',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      '-shortest',
      path,
    ]);
    return await readFile(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function createApi(): Promise<INestApplication<App>> {
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleFixture.createNestApplication<INestApplication<App>>();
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
  return app;
}

/** The video-worker's root module, started like its entrypoint (no HTTP). */
async function createWorker(): Promise<TestingModule> {
  const worker = await Test.createTestingModule({
    imports: [WorkerModule],
  }).compile();
  await worker.init();
  return worker;
}

describe('videos', () => {
  let app: INestApplication<App>;
  let worker: TestingModule;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  let ownerToken: string;
  let mp4: Buffer;

  beforeAll(async () => {
    mp4 = await generateTwoPartMp4();
    app = await createApi();
    worker = await createWorker();
    dataSource = app.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    storageService = app.get(StorageService);
    throttlerStorage = app.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 60_000);

  afterAll(async () => {
    // Stop consuming first, then drop every key of this suite's queue
    await worker?.close();
    if (app) {
      await app
        .get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE))
        .obliterate({ force: true });
      await app.close();
    }
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    ownerToken = await registerConfirmAndLogin(OWNER_EMAIL, PASSWORD);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    // Leave no objects or open uploads behind in MinIO
    for (const row of await videoRepository.find()) {
      if (row.multipart_upload_id) {
        await storageService.abortMultipartUpload(
          row.storage_key,
          row.multipart_upload_id,
        );
      }
      await storageService.deleteObject(row.storage_key);
      if (row.thumbnail_key) {
        await storageService.deleteObject(row.thumbnail_key);
      }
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

  function api(
    method: 'get' | 'post',
    path: string,
    body?: object,
  ): request.Test {
    const req = request(app.getHttpServer())
      [method](path)
      .set('Authorization', `Bearer ${ownerToken}`);
    return body ? req.send(body) : req;
  }

  /**
   * The browser's side of an upload: initiate, sign every part, PUT each
   * slice straight to MinIO and complete with the returned ETags.
   */
  async function uploadThroughApi(
    bytes: Buffer,
    filename: string,
  ): Promise<{ id: string; partCount: number }> {
    const created = await api('post', '/videos', {
      filename,
      size_bytes: bytes.length,
      mime_type: 'video/mp4',
    }).expect(201);
    const { id, part_size_bytes, part_count } = bodyOf(created) as {
      id: string;
      part_size_bytes: number;
      part_count: number;
    };

    const partNumbers = Array.from({ length: part_count }, (_, i) => i + 1);
    const signed = await api('post', `/videos/${id}/upload/part-urls`, {
      part_numbers: partNumbers,
    }).expect(200);
    const urls = (
      bodyOf(signed).parts as { part_number: number; url: string }[]
    )
      .sort((a, b) => a.part_number - b.part_number)
      .map((part) => part.url);

    const parts: { part_number: number; etag: string }[] = [];
    for (const [i, url] of urls.entries()) {
      const slice = bytes.subarray(
        i * part_size_bytes,
        (i + 1) * part_size_bytes,
      );
      const put = await putSignedUrl(url, slice);
      expect(put.status).toBe(200);
      parts.push({ part_number: i + 1, etag: put.etag! });
    }

    const completed = await api('post', `/videos/${id}/upload/complete`, {
      parts,
    }).expect(202);
    expect(bodyOf(completed).processing_status).toBe(
      VideoProcessingStatus.PROCESSING,
    );
    return { id, partCount: part_count };
  }

  /** Polls `GET /videos/:id` until the worker leaves `processing`. */
  async function waitForProcessing(
    id: string,
  ): Promise<Record<string, unknown>> {
    const deadline = Date.now() + PROCESSING_DEADLINE_MS;
    for (;;) {
      const res = await api('get', `/videos/${id}`).expect(200);
      const body = bodyOf(res);
      if (body.processing_status !== VideoProcessingStatus.PROCESSING) {
        return body;
      }
      if (Date.now() > deadline) {
        throw new Error(`Video ${id} still processing after the deadline`);
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  }

  // 1. Fluxo completo: upload multipart → worker → streaming e download

  it('upload-multipart-ate-ready-stream-e-download', async () => {
    expect(mp4.length).toBeGreaterThan(UPLOAD_PART_SIZE_BYTES);

    const { id, partCount } = await uploadThroughApi(mp4, 'sample.mp4');
    expect(partCount).toBe(2);

    const video = await waitForProcessing(id);
    expect(video.processing_status).toBe(VideoProcessingStatus.READY);
    expect(video.failure_reason).toBeNull();
    expect(video.duration_seconds).toBeCloseTo(FIXTURE_DURATION_SECONDS, 0);
    expect(video.width).toBe(480);
    expect(video.height).toBe(270);
    expect(video.video_codec).toBe('h264');

    const row = await videoRepository.findOneByOrFail({ public_id: id });
    expect(row.duration_seconds).not.toBeNull();
    // The worker names the thumbnail after the public id (SI-03.8)
    expect(row.thumbnail_key).toBe(`thumbnails/${id}.jpg`);
    expect(await storageService.headObject(row.thumbnail_key!)).not.toBeNull();

    const stream = await api('get', `/videos/${id}/stream-url`).expect(200);
    const ranged = await getSignedUrl(bodyOf(stream).url as string, {
      Range: 'bytes=0-1023',
    });
    expect(ranged.status).toBe(206);
    expect(ranged.body.equals(mp4.subarray(0, 1024))).toBe(true);

    const download = await api('get', `/videos/${id}/download-url`).expect(200);
    const file = await getSignedUrl(bodyOf(download).url as string);
    expect(file.status).toBe(200);
    expect(file.body.length).toBe(mp4.length);
    expect(file.body.equals(mp4)).toBe(true);
  }, 120_000);

  // 2. Arquivo inválido termina em failed

  it('arquivo-invalido-termina-em-failed', async () => {
    const garbage = randomBytes(4096);

    const { id } = await uploadThroughApi(garbage, 'not-a-video.mp4');

    const video = await waitForProcessing(id);
    expect(video.processing_status).toBe(VideoProcessingStatus.FAILED);
    expect(video.failure_reason).toBe('PROBE_FAILED');

    const res = await api('get', `/videos/${id}/stream-url`).expect(409);
    expect(bodyOf(res).error).toBe('VIDEO_NOT_READY');
  }, 120_000);

  // 3. Validação dos DTOs em cada endpoint com corpo

  it('post-videos-com-corpo-invalido-retorna-400', async () => {
    const res = await api('post', '/videos', {
      filename: 'sample.mp4',
      size_bytes: 0,
      mime_type: 'video/x-matroska',
    }).expect(400);
    expect(bodyOf(res).error).toBe('VALIDATION_ERROR');
  });

  it('part-urls-com-corpo-invalido-retorna-400', async () => {
    const created = await api('post', '/videos', {
      filename: 'sample.mp4',
      size_bytes: 4096,
      mime_type: 'video/mp4',
    }).expect(201);

    const res = await api(
      'post',
      `/videos/${bodyOf(created).id as string}/upload/part-urls`,
      { part_numbers: [] },
    ).expect(400);
    expect(bodyOf(res).error).toBe('VALIDATION_ERROR');
  });

  it('complete-com-corpo-invalido-retorna-400', async () => {
    const created = await api('post', '/videos', {
      filename: 'sample.mp4',
      size_bytes: 4096,
      mime_type: 'video/mp4',
    }).expect(201);

    const res = await api(
      'post',
      `/videos/${bodyOf(created).id as string}/upload/complete`,
      { parts: [{ part_number: 0, etag: '' }] },
    ).expect(400);
    expect(bodyOf(res).error).toBe('VALIDATION_ERROR');
  });
});
