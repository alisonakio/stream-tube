import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { Channel } from '../src/channels/entities/channel.entity';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { User } from '../src/users/entities/user.entity';
import { Video } from '../src/videos/entities/video.entity';

// supertest types the body as any
const bodyOf = (res: request.Response) => res.body as Record<string, unknown>;

const EMAIL = 'uploader@example.com';
const PASSWORD = 'password123';

function validBody(): Record<string, unknown> {
  return {
    filename: 'Minhas férias.mp4',
    size_bytes: 52428800,
    mime_type: 'video/mp4',
  };
}

describe('videos-create', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let throttlerStorage: ThrottlerStorageService;
  let accessToken: string;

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
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    accessToken = await registerConfirmAndLogin(EMAIL, PASSWORD);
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

  // 1. Iniciar upload e criar rascunho

  test('cria-rascunho-com-particionamento', async () => {
    const body = validBody();

    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${accessToken}`)
      .send(body)
      .expect(201);

    const payload = bodyOf(res);
    expect(payload.id).toMatch(/^[0-9A-Za-z]{11}$/);
    expect(payload).toMatchObject({
      title: 'Minhas férias',
      processing_status: 'uploading',
      publication_status: 'draft',
      part_size_bytes: 16777216,
      part_count: 4,
    });

    const user = await dataSource
      .getRepository(User)
      .findOneByOrFail({ email: EMAIL });
    const channel = await dataSource
      .getRepository(Channel)
      .findOneByOrFail({ user_id: user.id });
    const row = await videoRepository.findOneByOrFail({
      public_id: payload.id as string,
    });
    expect(row.channel_id).toBe(channel.id);
    expect(row.original_filename).toBe(body.filename);
    expect(row.declared_size_bytes).toBe(String(body.size_bytes));
    expect(row.declared_mime_type).toBe(body.mime_type);
    expect(row.multipart_upload_id).toEqual(expect.any(String));

    // Do not leave an open multipart upload behind in MinIO
    await app
      .get(StorageService)
      .abortMultipartUpload(row.storage_key, row.multipart_upload_id!);
  });

  test('rejeita-mime-fora-da-allowlist', async () => {
    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ ...validBody(), mime_type: 'video/x-matroska' })
      .expect(400);

    expect(bodyOf(res)).toEqual({
      statusCode: 400,
      error: 'VALIDATION_ERROR',
      message: expect.arrayContaining([
        expect.stringContaining('mime_type'),
      ]) as unknown,
    });
    expect(await videoRepository.count()).toBe(0);
  });

  test('rejeita-tamanho-acima-de-10gib', async () => {
    await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ ...validBody(), size_bytes: 10737418241 })
      .expect(400);

    expect(await videoRepository.count()).toBe(0);
  });

  test('exige-autenticacao', async () => {
    await request(app.getHttpServer())
      .post('/videos')
      .send(validBody())
      .expect(401);

    expect(await videoRepository.count()).toBe(0);
  });
});
