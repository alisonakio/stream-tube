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
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import {
  Video,
  VideoProcessingStatus,
} from '../src/videos/entities/video.entity';

// supertest types the body as any
const bodyOf = (res: request.Response) => res.body as Record<string, unknown>;

const OWNER_EMAIL = 'owner@example.com';
const OTHER_EMAIL = 'other@example.com';
const PASSWORD = 'password123';

const METADATA_KEYS = [
  'duration_seconds',
  'width',
  'height',
  'video_codec',
  'audio_codec',
  'container',
  'bitrate',
  'size_bytes',
];

describe('videos-get', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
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
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    ownerToken = await registerConfirmAndLogin(OWNER_EMAIL, PASSWORD);
    otherToken = await registerConfirmAndLogin(OTHER_EMAIL, PASSWORD);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    // Leave no open uploads behind in MinIO
    for (const row of await videoRepository.find()) {
      if (row.multipart_upload_id) {
        await storageService.abortMultipartUpload(
          row.storage_key,
          row.multipart_upload_id,
        );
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

  /** Creates the owner's video, left in `uploading` with an open upload. */
  async function createVideo(): Promise<Video> {
    const created = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ filename: 'clip.mp4', size_bytes: 1024, mime_type: 'video/mp4' })
      .expect(201);
    return videoRepository.findOneByOrFail({
      public_id: bodyOf(created).id as string,
    });
  }

  // 1. Consultar status e metadados do vídeo

  it('dono-ve-status-e-metadados', async () => {
    const video = await createVideo();

    const uploading = await request(app.getHttpServer())
      .get(`/videos/${video.public_id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    const body = bodyOf(uploading);
    expect(body).toMatchObject({
      id: video.public_id,
      processing_status: 'uploading',
      publication_status: 'draft',
    });
    for (const key of METADATA_KEYS) {
      expect(body[key]).toBeNull();
    }
    for (const key of ['storage_key', 'multipart_upload_id', 'thumbnail_key']) {
      expect(body).not.toHaveProperty(key);
    }
    expect(Object.values(body)).not.toContain(video.id);

    await videoRepository.update(
      { id: video.id },
      {
        processing_status: VideoProcessingStatus.READY,
        duration_seconds: '2.000',
        width: 320,
        height: 240,
        video_codec: 'h264',
        audio_codec: 'aac',
        container: 'mp4',
        bitrate: '250000',
        size_bytes: '1024',
      },
    );

    const ready = await request(app.getHttpServer())
      .get(`/videos/${video.public_id}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(200);

    expect(bodyOf(ready)).toMatchObject({
      id: video.public_id,
      processing_status: 'ready',
      duration_seconds: 2,
      width: 320,
      height: 240,
      video_codec: 'h264',
      audio_codec: 'aac',
      container: 'mp4',
      bitrate: 250000,
      size_bytes: 1024,
    });
  });

  it('nao-dono-inexistente-ou-malformado-retorna-404', async () => {
    const video = await createVideo();

    const notOwner = await request(app.getHttpServer())
      .get(`/videos/${video.public_id}`)
      .set('Authorization', `Bearer ${otherToken}`)
      .expect(404);
    expect(bodyOf(notOwner).error).toBe('VIDEO_NOT_FOUND');

    const unknown = await request(app.getHttpServer())
      .get('/videos/AAAAAAAAAAA')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(404);
    expect(bodyOf(unknown).error).toBe('VIDEO_NOT_FOUND');

    const malformed = await request(app.getHttpServer())
      .get('/videos/abc')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(404);
    expect(bodyOf(malformed).error).toBe('VIDEO_NOT_FOUND');
  });

  it('exige-autenticacao', async () => {
    const video = await createVideo();

    await request(app.getHttpServer())
      .get(`/videos/${video.public_id}`)
      .expect(401);
  });
});
