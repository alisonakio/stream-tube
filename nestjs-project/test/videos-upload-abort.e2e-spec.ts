// Own prefix so no job from this suite ever reaches a running video-worker.
// Set before AppModule builds its config: queue.config reads process.env.
process.env.QUEUE_PREFIX = 'test-e2e';

import { ListMultipartUploadsCommand, S3Client } from '@aws-sdk/client-s3';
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
import {
  Video,
  VideoProcessingStatus,
} from '../src/videos/entities/video.entity';

// supertest types the body as any
const bodyOf = (res: request.Response) => res.body as Record<string, unknown>;

const OWNER_EMAIL = 'owner@example.com';
const OTHER_EMAIL = 'other@example.com';
const PASSWORD = 'password123';

describe('videos-upload-abort', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  let rawClient: S3Client;
  let bucket: string;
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

    const config = storageConfig();
    bucket = config.bucket;
    rawClient = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
    });
  });

  afterAll(async () => {
    rawClient.destroy();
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

  function abort(token: string, videoId: string): request.Test {
    return request(app.getHttpServer())
      .delete(`/videos/${videoId}/upload`)
      .set('Authorization', `Bearer ${token}`);
  }

  async function openUploadIds(key: string): Promise<string[]> {
    const { Uploads } = await rawClient.send(
      new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: key }),
    );
    return (Uploads ?? []).map((u) => u.UploadId!);
  }

  // 1. Abortar upload em andamento

  test('dono-aborta-e-rascunho-some', async () => {
    const video = await createVideo();
    expect(await openUploadIds(video.storage_key)).toContain(
      video.multipart_upload_id,
    );

    const res = await abort(ownerToken, video.public_id).expect(204);

    expect(res.text).toBe('');
    expect(
      await videoRepository.findOneBy({ public_id: video.public_id }),
    ).toBeNull();
    expect(await openUploadIds(video.storage_key)).not.toContain(
      video.multipart_upload_id,
    );
  });

  test('video-fora-de-uploading-retorna-409', async () => {
    const video = await createVideo();
    await videoRepository.update(video.id, {
      processing_status: VideoProcessingStatus.PROCESSING,
    });

    const res = await abort(ownerToken, video.public_id).expect(409);

    expect(bodyOf(res).error).toBe('INVALID_UPLOAD_STATE');
    expect(
      await videoRepository.findOneBy({ public_id: video.public_id }),
    ).not.toBeNull();
  });

  test('nao-dono-recebe-404', async () => {
    const video = await createVideo();

    const res = await abort(otherToken, video.public_id).expect(404);

    expect(bodyOf(res).error).toBe('VIDEO_NOT_FOUND');
    expect(
      await videoRepository.findOneBy({ public_id: video.public_id }),
    ).not.toBeNull();
  });
});
