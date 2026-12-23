// Own prefix so no job from this suite ever reaches a running video-worker.
// Set before AppModule builds its config: queue.config reads process.env.
process.env.QUEUE_PREFIX = 'test-e2e';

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
const PASSWORD = 'password123';
/** One small part: the last (and only) part may be under 5 MiB. */
const PART_BYTES = Buffer.alloc(1024, 5);

describe('videos-upload-abort-orphan-object', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  let ownerToken: string;
  const touchedKeys: string[] = [];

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
    jest.restoreAllMocks();
    // Leave no objects behind in MinIO
    for (const key of touchedKeys.splice(0)) {
      await storageService.deleteObject(key);
    }
  });

  /**
   * A video whose multipart upload was completed in the storage but whose row
   * is still `uploading`, as after a complete that never reached the database.
   */
  async function createOrphanedObject(): Promise<Video> {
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
    await storageService.completeMultipartUpload(
      row.storage_key,
      row.multipart_upload_id!,
      [{ partNumber: 1, etag: put.etag! }],
    );
    return row;
  }

  function abort(videoId: string): request.Test {
    return request(app.getHttpServer())
      .delete(`/videos/${videoId}/upload`)
      .set('Authorization', `Bearer ${ownerToken}`);
  }

  // 1. Abort depois de um complete que não chegou ao banco

  test('abort-apaga-linha-e-objeto', async () => {
    const video = await createOrphanedObject();

    const res = await abort(video.public_id).expect(204);

    expect(res.text).toBe('');
    expect(await videoRepository.findOneBy({ id: video.id })).toBeNull();
    expect(await storageService.headObject(video.storage_key)).toBeNull();
  });

  test('falha-no-delete-do-objeto-mantem-a-linha', async () => {
    const video = await createOrphanedObject();
    jest
      .spyOn(storageService, 'deleteObject')
      .mockRejectedValueOnce(new Error('storage down'));

    await abort(video.public_id).expect(500);

    const kept = await videoRepository.findOneByOrFail({ id: video.id });
    expect(kept.processing_status).toBe(VideoProcessingStatus.UPLOADING);

    jest.restoreAllMocks();
    await abort(video.public_id).expect(204);

    expect(await videoRepository.findOneBy({ id: video.id })).toBeNull();
    expect(await storageService.headObject(video.storage_key)).toBeNull();
  });

  test('transicao-concorrente-retorna-409-e-preserva-objeto', async () => {
    const video = await createOrphanedObject();
    jest
      .spyOn(storageService, 'abortMultipartUpload')
      .mockImplementationOnce(async (key, uploadId) => {
        // A concurrent complete lands before the service touches the row
        await videoRepository.update(video.id, {
          processing_status: VideoProcessingStatus.PROCESSING,
        });
        // The once-implementation is already used up: this reaches the real one
        await storageService.abortMultipartUpload(key, uploadId);
      });

    const res = await abort(video.public_id).expect(409);

    expect(bodyOf(res).error).toBe('INVALID_UPLOAD_STATE');
    const kept = await videoRepository.findOneByOrFail({ id: video.id });
    expect(kept.processing_status).toBe(VideoProcessingStatus.PROCESSING);
    expect(await storageService.headObject(video.storage_key)).not.toBeNull();
  });
});
