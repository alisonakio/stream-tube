import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { type Job, UnrecoverableError } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import {
  generateVideoFixtures,
  type VideoFixtures,
} from '../test/video-fixtures';
import { User } from '../users/entities/user.entity';
import {
  Video,
  VideoFailureReason,
  VideoProcessingStatus,
} from '../videos/entities/video.entity';
import { generatePublicId } from '../videos/public-id.util';
import type { ProcessVideoJobData } from '../videos/video-processing.queue';
import { FfmpegService } from './ffmpeg.service';
import { StuckVideosSweeper } from './stuck-videos.sweeper';
import { VideoProcessor } from './video.processor';
import { THUMBNAIL_WIDTH_PX } from './worker.constants';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

function buildJob(videoId: string, attemptsMade = 0): Job<ProcessVideoJobData> {
  return {
    data: { videoId },
    attemptsMade,
    opts: { attempts: 3 },
  } as Job<ProcessVideoJobData>;
}

describe('VideoProcessor (integration)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storageService: StorageService;
  let ffmpegService: FfmpegService;
  let processor: VideoProcessor;
  let fixtures: VideoFixtures;
  const storedObjects: string[] = [];

  beforeAll(async () => {
    // The processor is called directly: no BullMQ worker is started here
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video]),
        StorageModule,
      ],
      providers: [
        FfmpegService,
        VideoProcessor,
        // The sweep has its own integration suite; no queue is needed here
        { provide: StuckVideosSweeper, useValue: { sweep: jest.fn() } },
      ],
    }).compile();

    dataSource = module.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    storageService = module.get(StorageService);
    ffmpegService = module.get(FfmpegService);
    processor = module.get(VideoProcessor);
    fixtures = await generateVideoFixtures();
  }, 60000);

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const key of storedObjects.splice(0)) {
      await storageService.deleteObject(key);
    }
  });

  let userCounter = 0;
  /** A `processing` video whose upload is already in the bucket. */
  async function createProcessingVideo(
    body: Buffer,
    mimeType: string,
  ): Promise<Video> {
    const n = ++userCounter;
    const user = await dataSource.getRepository(User).save({
      email: `worker_${n}@example.com`,
      password: 'hashed',
    });
    const channel = await dataSource.getRepository(Channel).save({
      name: `worker${n}`,
      nickname: `worker_${n}`,
      user_id: user.id,
    });
    const publicId = generatePublicId();
    const storageKey = `videos/${publicId}`;
    await storageService.putObject(storageKey, body, mimeType);
    storedObjects.push(storageKey, `thumbnails/${publicId}.jpg`);
    return videoRepository.save({
      public_id: publicId,
      channel_id: channel.id,
      title: 'Fixture',
      original_filename: 'fixture.mp4',
      declared_size_bytes: String(body.length),
      declared_mime_type: mimeType,
      processing_status: VideoProcessingStatus.PROCESSING,
      storage_key: storageKey,
    });
  }

  it('takes an MP4 H.264/AAC from processing to ready with metadata and thumbnail', async () => {
    const video = await createProcessingVideo(fixtures.mp4, 'video/mp4');

    await processor.process(buildJob(video.id));

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row).toMatchObject({
      processing_status: VideoProcessingStatus.READY,
      width: 320,
      height: 240,
      video_codec: 'h264',
      audio_codec: 'aac',
      container: 'mp4',
      size_bytes: String(fixtures.mp4.length),
      thumbnail_key: `thumbnails/${video.public_id}.jpg`,
      failure_reason: null,
    });
    expect(Number(row.duration_seconds)).toBeCloseTo(2, 0);
    expect(Number(row.bitrate)).toBeGreaterThan(0);

    const thumbnail = await storageService.headObject(row.thumbnail_key!);
    expect(thumbnail?.contentType).toBe('image/jpeg');
    const thumbnailUrl = await storageService.presignGet(row.thumbnail_key!, {
      public: false,
      expiresIn: 300,
    });
    const { streams } = await ffmpegService.probe(thumbnailUrl);
    expect(streams[0].width).toBe(THUMBNAIL_WIDTH_PX);
  }, 30000);

  it('takes a WebM VP9/Opus to ready', async () => {
    const video = await createProcessingVideo(fixtures.webm, 'video/webm');

    await processor.process(buildJob(video.id));

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row).toMatchObject({
      processing_status: VideoProcessingStatus.READY,
      video_codec: 'vp9',
      audio_codec: 'opus',
      container: 'webm',
    });
  }, 30000);

  it('fails an MKV/HEVC declared as video/mp4 with UNSUPPORTED_FORMAT and no retry', async () => {
    const video = await createProcessingVideo(fixtures.mkv, 'video/mp4');

    await expect(processor.process(buildJob(video.id))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.processing_status).toBe(VideoProcessingStatus.FAILED);
    expect(row.failure_reason).toBe(VideoFailureReason.UNSUPPORTED_FORMAT);
    expect(row.thumbnail_key).toBeNull();
    expect(
      await storageService.headObject(`thumbnails/${video.public_id}.jpg`),
    ).toBeNull();
  }, 30000);

  it('fails a WebM VP9/Opus declared as video/mp4 with UNSUPPORTED_FORMAT and no retry', async () => {
    const video = await createProcessingVideo(fixtures.webm, 'video/mp4');

    await expect(processor.process(buildJob(video.id))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row).toMatchObject({
      processing_status: VideoProcessingStatus.FAILED,
      failure_reason: VideoFailureReason.UNSUPPORTED_FORMAT,
      thumbnail_key: null,
    });
    expect(
      await storageService.headObject(`thumbnails/${video.public_id}.jpg`),
    ).toBeNull();
    // A rejected upload is deleted, never rewritten to its real type
    expect(await storageService.headObject(video.storage_key)).toBeNull();
  }, 30000);

  it('leaves the bucket without videos/{public_id} after UNSUPPORTED_FORMAT', async () => {
    const video = await createProcessingVideo(fixtures.mkv, 'video/mp4');
    expect(await storageService.headObject(video.storage_key)).not.toBeNull();

    await expect(processor.process(buildJob(video.id))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    expect(video.storage_key).toBe(`videos/${video.public_id}`);
    expect(await storageService.headObject(video.storage_key)).toBeNull();
    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.processing_status).toBe(VideoProcessingStatus.FAILED);
  }, 30000);

  it('does not fail when cleaning up a video whose files are already gone', async () => {
    const video = await createProcessingVideo(
      Buffer.from('not a video at all'),
      'video/mp4',
    );
    await storageService.deleteObject(video.storage_key);

    await processor.onFailed(
      buildJob(video.id, 3),
      new Error('object vanished'),
    );

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.failure_reason).toBe(VideoFailureReason.PROBE_FAILED);
    expect(await storageService.headObject(video.storage_key)).toBeNull();
  }, 30000);

  it('fails an unreadable object with PROBE_FAILED once the attempts are exhausted', async () => {
    const video = await createProcessingVideo(
      Buffer.from('not a video at all'),
      'video/mp4',
    );
    const error = await processor
      .process(buildJob(video.id))
      .then(() => new Error('process should have failed'))
      .catch((e: Error) => e);

    // Attempts remain: the video stays in processing
    await processor.onFailed(buildJob(video.id, 1), error);
    const midway = await videoRepository.findOneByOrFail({ id: video.id });
    expect(midway.processing_status).toBe(VideoProcessingStatus.PROCESSING);

    await processor.onFailed(buildJob(video.id, 3), error);

    const row = await videoRepository.findOneByOrFail({ id: video.id });
    expect(row.processing_status).toBe(VideoProcessingStatus.FAILED);
    expect(row.failure_reason).toBe(VideoFailureReason.PROBE_FAILED);
    expect(await storageService.headObject(video.storage_key)).toBeNull();
  }, 30000);

  it('does not change the row nor the thumbnail when a ready video is reprocessed', async () => {
    const video = await createProcessingVideo(fixtures.mp4, 'video/mp4');
    await processor.process(buildJob(video.id));
    const before = await videoRepository.findOneByOrFail({ id: video.id });
    const thumbnailBefore = await storageService.headObject(
      before.thumbnail_key!,
    );
    const putSpy = jest.spyOn(storageService, 'putObject');

    await processor.process(buildJob(video.id));

    const after = await videoRepository.findOneByOrFail({ id: video.id });
    expect(after).toEqual(before);
    expect(putSpy).not.toHaveBeenCalled();
    expect(await storageService.headObject(before.thumbnail_key!)).toEqual(
      thumbnailBefore,
    );
  }, 30000);
});
