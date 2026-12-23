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
import { Video } from '../src/videos/entities/video.entity';

// supertest types the body as any
const bodyOf = (res: request.Response) => res.body as Record<string, unknown>;

const OWNER_EMAIL = 'owner@example.com';
const PASSWORD = 'password123';

/** 50 MiB → 3 full parts of 16 MiB plus a 2 MiB last part. */
const VIDEO_SIZE_BYTES = 52428800;
const PART_SIZE_BYTES = 16777216;
const LAST_PART_SIZE_BYTES = 2097152;

describe('videos-upload-part-size', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let throttlerStorage: ThrottlerStorageService;
  let ownerToken: string;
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

    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        filename: 'sample.mp4',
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

  async function signParts(
    partNumbers: number[],
  ): Promise<{ part_number: number; url: string }[]> {
    const res = await request(app.getHttpServer())
      .post(`/videos/${videoId}/upload/part-urls`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ part_numbers: partNumbers })
      .expect(200);
    return bodyOf(res).parts as { part_number: number; url: string }[];
  }

  // 1. Tamanho de parte assinado na URL

  test('url-assina-content-length', async () => {
    const parts = await signParts([1, 4]);

    expect(parts).toHaveLength(2);
    for (const { url } of parts) {
      expect(new URL(url).searchParams.get('X-Amz-SignedHeaders')).toContain(
        'content-length',
      );
    }
  });

  test('parte-cheia-aceita-so-16-mib', async () => {
    const [{ url }] = await signParts([1]);

    const bigger = await putSignedUrl(
      url,
      Buffer.alloc(PART_SIZE_BYTES + 1, 1),
    );
    expect(bigger.status).toBe(403);

    const exact = await putSignedUrl(url, Buffer.alloc(PART_SIZE_BYTES, 1));
    expect(exact.status).toBe(200);
    expect(exact.etag).toEqual(expect.stringMatching(/.+/));
  });

  test('ultima-parte-aceita-so-o-resto', async () => {
    const [{ url }] = await signParts([4]);

    const full = await putSignedUrl(url, Buffer.alloc(PART_SIZE_BYTES, 1));
    expect(full.status).toBe(403);

    const exact = await putSignedUrl(
      url,
      Buffer.alloc(LAST_PART_SIZE_BYTES, 1),
    );
    expect(exact.status).toBe(200);
    expect(exact.etag).toEqual(expect.stringMatching(/.+/));
  });
});
