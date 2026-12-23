import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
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
  VideoProcessingStatus,
} from '../src/videos/entities/video.entity';

// supertest types the body as any
const bodyOf = (res: request.Response) => res.body as Record<string, unknown>;

const OWNER_EMAIL = 'owner@example.com';
const OTHER_EMAIL = 'other@example.com';
const PASSWORD = 'password123';

/** 50 MiB → part_count 4 with 16 MiB parts. */
const VIDEO_SIZE_BYTES = 52428800;
const PART_SIZE_BYTES = 16777216;

describe('videos-upload-part-urls', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let throttlerStorage: ThrottlerStorageService;
  let ownerToken: string;
  let otherToken: string;
  let videoId: string;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    ownerToken = await registerConfirmAndLogin(app, OWNER_EMAIL, PASSWORD);
    otherToken = await registerConfirmAndLogin(app, OTHER_EMAIL, PASSWORD);

    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: 'Minhas férias.mp4',
        size_bytes: VIDEO_SIZE_BYTES,
        mime_type: 'video/mp4',
      })
      .expect(201);
    expect(bodyOf(res).part_count).toBe(4);
    videoId = bodyOf(res).id as string;
  });

  afterEach(async () => {
    // Do not leave an open multipart upload behind in MinIO
    const row = await videoRepository.findOneBy({ public_id: videoId });
    if (row?.multipart_upload_id) {
      await app
        .get(StorageService)
        .abortMultipartUpload(row.storage_key, row.multipart_upload_id);
    }
  });

  function signParts(token: string, partNumbers: unknown): request.Test {
    return request(app.getHttpServer())
      .post(`/videos/${videoId}/upload/part-urls`)
      .set('Authorization', `Bearer ${token}`)
      .send({ part_numbers: partNumbers });
  }

  // 1. Assinar URLs de parte do upload multipart

  test('dono-recebe-urls-assinadas', async () => {
    const res = await signParts(ownerToken, [1, 2]).expect(200);

    const payload = bodyOf(res);
    const parts = payload.parts as { part_number: number; url: string }[];
    expect(parts).toHaveLength(2);
    expect(parts.map((p) => p.part_number)).toEqual([1, 2]);
    for (const part of parts) {
      expect(part.url).toEqual(expect.any(String));
    }
    expect(Number.isInteger(payload.expires_in)).toBe(true);
    expect(payload.expires_in).toBeGreaterThan(0);

    const put = await putSignedUrl(
      parts[0].url,
      Buffer.alloc(PART_SIZE_BYTES, 1),
    );
    expect(put.status).toBe(200);
    expect(put.etag).toEqual(expect.stringMatching(/.+/));
  });

  test('nao-dono-recebe-404', async () => {
    const res = await signParts(otherToken, [1]).expect(404);

    expect(bodyOf(res).error).toBe('VIDEO_NOT_FOUND');
  });

  test('video-fora-de-uploading-retorna-409', async () => {
    await videoRepository.update(
      { public_id: videoId },
      { processing_status: VideoProcessingStatus.PROCESSING },
    );

    const res = await signParts(ownerToken, [1]).expect(409);

    expect(bodyOf(res).error).toBe('INVALID_UPLOAD_STATE');
  });

  test('part-numbers-invalidos-retornam-400', async () => {
    await signParts(ownerToken, [0]).expect(400);

    // Above part_count: 4
    await signParts(ownerToken, [5]).expect(400);
  });
});
