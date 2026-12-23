// Own prefix so no job from this suite ever reaches a running video-worker.
// Set before AppModule builds its config: queue.config reads process.env.
process.env.QUEUE_PREFIX = 'test-e2e';

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import storageConfig from '../src/config/storage.config';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { getSignedUrl } from '../src/test/signed-get';
import {
  Video,
  VideoProcessingStatus,
} from '../src/videos/entities/video.entity';

// supertest types the body as any
const bodyOf = (res: request.Response) => res.body as Record<string, unknown>;

const OWNER_EMAIL = 'owner@example.com';
const OTHER_EMAIL = 'other@example.com';
const PASSWORD = 'password123';
const ORIGINAL_FILENAME = 'Minhas "férias".mp4';
const OBJECT_SIZE = 4096;

async function createApp(
  urlTtlSeconds?: number,
): Promise<INestApplication<App>> {
  const builder = Test.createTestingModule({ imports: [AppModule] });
  if (urlTtlSeconds !== undefined) {
    builder
      .overrideProvider(storageConfig.KEY)
      .useValue({ ...storageConfig(), urlTtlSeconds });
  }
  const moduleFixture = await builder.compile();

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

describe('videos-playback-urls', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  let ownerToken: string;
  let otherToken: string;
  let video: Video;

  beforeAll(async () => {
    app = await createApp();
    dataSource = app.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    storageService = app.get(StorageService);
    throttlerStorage = app.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    ownerToken = await registerConfirmAndLogin(OWNER_EMAIL, PASSWORD);
    otherToken = await registerConfirmAndLogin(OTHER_EMAIL, PASSWORD);
    video = await createReadyVideo();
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

  /**
   * The owner's video with its object written straight to MinIO and the row
   * flipped to `ready`, without depending on the worker.
   */
  async function createReadyVideo(): Promise<Video> {
    const created = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: ORIGINAL_FILENAME,
        size_bytes: OBJECT_SIZE,
        mime_type: 'video/mp4',
      })
      .expect(201);
    const row = await videoRepository.findOneByOrFail({
      public_id: bodyOf(created).id as string,
    });

    await storageService.abortMultipartUpload(
      row.storage_key,
      row.multipart_upload_id!,
    );
    const bytes = Buffer.alloc(OBJECT_SIZE);
    for (let i = 0; i < OBJECT_SIZE; i++) bytes[i] = i % 256;
    await storageService.putObject(row.storage_key, bytes, 'video/mp4');
    await videoRepository.update(
      { id: row.id },
      {
        processing_status: VideoProcessingStatus.READY,
        multipart_upload_id: null,
      },
    );
    return videoRepository.findOneByOrFail({ id: row.id });
  }

  function getUrl(
    route: 'stream-url' | 'download-url',
    token: string,
  ): request.Test {
    return request(app.getHttpServer())
      .get(`/videos/${video.public_id}/${route}`)
      .set('Authorization', `Bearer ${token}`);
  }

  // 1. Emitir URLs de streaming e download

  it('stream-url-aceita-range', async () => {
    const res = await getUrl('stream-url', ownerToken).expect(200);

    const { url, expires_at } = bodyOf(res) as {
      url: string;
      expires_at: string;
    };
    expect(typeof url).toBe('string');
    expect(new Date(expires_at).toISOString()).toBe(expires_at);
    expect(new Date(expires_at).getTime()).toBeGreaterThan(Date.now());

    const ranged = await getSignedUrl(url, { Range: 'bytes=0-1023' });

    expect(ranged.status).toBe(206);
    expect(ranged.body).toHaveLength(1024);
  });

  it('download-url-forca-attachment-com-nome-original', async () => {
    const res = await getUrl('download-url', ownerToken).expect(200);

    const { url, expires_at } = bodyOf(res) as {
      url: string;
      expires_at: string;
    };
    expect(typeof expires_at).toBe('string');

    const download = await getSignedUrl(url);

    expect(download.status).toBe(200);
    const disposition = download.headers['content-disposition'] ?? '';
    expect(disposition.startsWith('attachment')).toBe(true);

    const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1];
    expect(encoded && decodeURIComponent(encoded)).toBe(ORIGINAL_FILENAME);

    const fallback = /filename="([^"]*)"/.exec(disposition)?.[1];
    expect(fallback).toBeDefined();
    expect(fallback).toMatch(/^[\x20-\x7e]+$/);
    expect(fallback).not.toMatch(/["\\/]/);
  });

  it('video-nao-pronto-retorna-409', async () => {
    for (const status of [
      VideoProcessingStatus.PROCESSING,
      VideoProcessingStatus.FAILED,
    ]) {
      await videoRepository.update(
        { id: video.id },
        { processing_status: status },
      );

      for (const route of ['stream-url', 'download-url'] as const) {
        const res = await getUrl(route, ownerToken).expect(409);
        expect(bodyOf(res).error).toBe('VIDEO_NOT_READY');
      }
    }
  });

  it('nao-dono-recebe-404', async () => {
    for (const route of ['stream-url', 'download-url'] as const) {
      const res = await getUrl(route, otherToken).expect(404);
      expect(bodyOf(res).error).toBe('VIDEO_NOT_FOUND');
    }
  });

  it('url-expirada-e-recusada', async () => {
    const shortLived = await createApp(1);
    try {
      const res = await request(shortLived.getHttpServer())
        .get(`/videos/${video.public_id}/stream-url`)
        .set('Authorization', `Bearer ${ownerToken}`)
        .expect(200);
      const { url, expires_at } = bodyOf(res) as {
        url: string;
        expires_at: string;
      };

      // Signatures are second-granular: wait a full second past the expiry
      const wait = new Date(expires_at).getTime() - Date.now() + 1500;
      await new Promise((resolve) => setTimeout(resolve, Math.max(wait, 0)));

      const expired = await getSignedUrl(url);

      expect(expired.status).toBe(403);
    } finally {
      await shortLived.close();
    }
  }, 30000);
});
