import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import type { CreateVideoDto } from './dto/create-video.dto';
import {
  Video,
  VideoProcessingStatus,
  VideoPublicationStatus,
} from './entities/video.entity';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideosService (integration)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let videosService: VideosService;
  let storageService: StorageService;
  let videoRepository: Repository<Video>;
  const openUploads: { key: string; uploadId: string }[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        VideosModule,
      ],
    }).compile();

    dataSource = module.get(DataSource);
    videosService = module.get(VideosService);
    storageService = module.get(StorageService);
    videoRepository = dataSource.getRepository(Video);
  }, 30000);

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    // Abort what the tests opened so MinIO does not keep orphaned uploads
    for (const { key, uploadId } of openUploads.splice(0)) {
      await storageService.abortMultipartUpload(key, uploadId);
    }
  });

  let userCounter = 0;
  async function createUserWithChannel(): Promise<{
    user: User;
    channel: Channel;
  }> {
    const n = ++userCounter;
    const user = await dataSource.getRepository(User).save({
      email: `videos_svc_${n}@example.com`,
      password: 'hashed',
    });
    const channel = await dataSource.getRepository(Channel).save({
      name: `videos${n}`,
      nickname: `videos_svc_${n}`,
      user_id: user.id,
    });
    return { user, channel };
  }

  const dto: CreateVideoDto = {
    filename: 'Minhas férias.mp4',
    size_bytes: 52_428_800,
    mime_type: 'video/mp4',
  };

  describe('initiateUpload', () => {
    it('persists an uploading draft in the user channel with an open multipart upload', async () => {
      const { user, channel } = await createUserWithChannel();

      const result = await videosService.initiateUpload(user.id, dto);

      const row = await videoRepository.findOneByOrFail({
        public_id: result.id,
      });
      expect(row.channel_id).toBe(channel.id);
      expect(row.title).toBe('Minhas férias');
      expect(row.original_filename).toBe(dto.filename);
      expect(row.declared_size_bytes).toBe(String(dto.size_bytes));
      expect(row.declared_mime_type).toBe(dto.mime_type);
      expect(row.processing_status).toBe(VideoProcessingStatus.UPLOADING);
      expect(row.publication_status).toBe(VideoPublicationStatus.DRAFT);
      expect(row.storage_key).toBe(`videos/${result.id}`);
      expect(row.multipart_upload_id).toEqual(expect.any(String));

      // The upload exists in MinIO: aborting an unknown id fails NoSuchUpload
      await expect(
        storageService.abortMultipartUpload(
          row.storage_key,
          row.multipart_upload_id!,
        ),
      ).resolves.toBeUndefined();
    });

    it('returns the response shape with the part split', async () => {
      const { user } = await createUserWithChannel();

      const result = await videosService.initiateUpload(user.id, dto);

      expect(result).toEqual({
        id: expect.stringMatching(/^[0-9A-Za-z]{11}$/) as unknown,
        title: 'Minhas férias',
        processing_status: VideoProcessingStatus.UPLOADING,
        publication_status: VideoPublicationStatus.DRAFT,
        part_size_bytes: 16_777_216,
        part_count: 4,
      });
      const row = await videoRepository.findOneByOrFail({
        public_id: result.id,
      });
      openUploads.push({
        key: row.storage_key,
        uploadId: row.multipart_upload_id!,
      });
    });

    it('deletes the draft when the storage refuses to open the upload', async () => {
      const { user } = await createUserWithChannel();
      jest
        .spyOn(storageService, 'createMultipartUpload')
        .mockRejectedValueOnce(new Error('storage down'));

      await expect(videosService.initiateUpload(user.id, dto)).rejects.toThrow(
        'storage down',
      );

      expect(await videoRepository.count()).toBe(0);
    });

    it('fails without writing when the user has no channel', async () => {
      const user = await dataSource.getRepository(User).save({
        email: 'no_channel@example.com',
        password: 'hashed',
      });

      await expect(videosService.initiateUpload(user.id, dto)).rejects.toThrow(
        /No channel/,
      );

      expect(await videoRepository.count()).toBe(0);
    });
  });
});
