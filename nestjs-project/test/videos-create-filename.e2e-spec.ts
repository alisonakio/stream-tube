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
import { Video } from '../src/videos/entities/video.entity';

// supertest types the body as any
const bodyOf = (res: request.Response) => res.body as Record<string, unknown>;

const OWNER_EMAIL = 'owner@example.com';
const PASSWORD = 'password123';

describe('videos-create-filename', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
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
  });

  afterEach(async () => {
    // Do not leave an open multipart upload behind in MinIO
    for (const row of await videoRepository.find()) {
      if (row.multipart_upload_id) {
        await app
          .get(StorageService)
          .abortMultipartUpload(row.storage_key, row.multipart_upload_id);
      }
    }
  });

  function createVideo(filename: string): request.Test {
    return request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ filename, size_bytes: 52428800, mime_type: 'video/mp4' });
  }

  async function expectRejected(filename: string): Promise<void> {
    const res = await createVideo(filename).expect(400);

    expect(bodyOf(res)).toMatchObject({
      statusCode: 400,
      error: 'VALIDATION_ERROR',
    });
    await expect(videoRepository.count()).resolves.toBe(0);
  }

  it('caractere-nul-retorna-400', async () => {
    await expectRejected('a\u0000.mp4');
  });

  it('mais-de-255-code-points-retorna-400', async () => {
    await expectRejected('a'.repeat(200) + '\ufe0f'.repeat(200));
  });

  it('exatamente-255-code-points-retorna-201', async () => {
    const filename = `${'a'.repeat(251)}.mp4`;

    await createVideo(filename).expect(201);

    const rows = await videoRepository.find();
    expect(rows).toHaveLength(1);
    expect(rows[0].original_filename).toBe(filename);
  });

  it('nome-com-acentos-continua-valido', async () => {
    const res = await createVideo('Minhas férias.mp4').expect(201);

    expect(bodyOf(res).title).toBe('Minhas férias');
  });
});
