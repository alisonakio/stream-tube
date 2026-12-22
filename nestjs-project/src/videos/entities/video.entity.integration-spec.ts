import { randomUUID } from 'crypto';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { generatePublicId } from '../public-id.util';
import {
  Video,
  VideoProcessingStatus,
  VideoPublicationStatus,
} from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;
  async function createChannel(): Promise<Channel> {
    const n = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `video_user_${n}@example.com`,
        password: 'hashed',
      }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: `Channel ${n}`,
        nickname: `video_chan_${n}`,
        user_id: user.id,
      }),
    );
  }

  function buildVideo(channelId: string, overrides: Partial<Video> = {}) {
    const publicId = generatePublicId();
    return videoRepository.create({
      public_id: publicId,
      channel_id: channelId,
      title: 'my-video',
      original_filename: 'my-video.mp4',
      declared_size_bytes: '1048576',
      declared_mime_type: 'video/mp4',
      storage_key: `videos/${publicId}`,
      ...overrides,
    });
  }

  it('should default processing_status to uploading and publication_status to draft', async () => {
    const channel = await createChannel();

    const saved = await videoRepository.save(buildVideo(channel.id));

    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found.processing_status).toBe(VideoProcessingStatus.UPLOADING);
    expect(found.publication_status).toBe(VideoPublicationStatus.DRAFT);
  });

  it('should leave description, upload, thumbnail, metadata and failure columns null on insert', async () => {
    const channel = await createChannel();

    const saved = await videoRepository.save(buildVideo(channel.id));

    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found).toMatchObject({
      description: null,
      multipart_upload_id: null,
      thumbnail_key: null,
      duration_seconds: null,
      width: null,
      height: null,
      video_codec: null,
      audio_codec: null,
      container: null,
      bitrate: null,
      size_bytes: null,
      failure_reason: null,
    });
  });

  it('should enforce unique public_id constraint', async () => {
    const channel = await createChannel();
    const duplicatedPublicId = generatePublicId();
    await videoRepository.save(
      buildVideo(channel.id, { public_id: duplicatedPublicId }),
    );

    await expect(
      videoRepository.save(
        buildVideo(channel.id, { public_id: duplicatedPublicId }),
      ),
    ).rejects.toThrow();
  });

  it('should reject a channel_id that does not reference an existing channel', async () => {
    await expect(
      videoRepository.save(buildVideo(randomUUID())),
    ).rejects.toThrow();
  });

  it('should reject a processing_status outside the enum', async () => {
    const channel = await createChannel();

    await expect(
      videoRepository.save(
        buildVideo(channel.id, {
          processing_status: 'deleted' as VideoProcessingStatus,
        }),
      ),
    ).rejects.toThrow();
  });

  it('should round-trip a declared size above 2^53 without precision loss', async () => {
    const channel = await createChannel();
    const hugeSize = '9007199254740993';

    const saved = await videoRepository.save(
      buildVideo(channel.id, { declared_size_bytes: hugeSize }),
    );

    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found.declared_size_bytes).toBe(hugeSize);
  });
});
