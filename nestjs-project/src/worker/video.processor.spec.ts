import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { type Job, UnrecoverableError } from 'bullmq';
import storageConfig from '../config/storage.config';
import { StorageService } from '../storage/storage.service';
import {
  type Video,
  Video as VideoEntity,
  VideoFailureReason,
  VideoProcessingStatus,
} from '../videos/entities/video.entity';
import type { ProcessVideoJobData } from '../videos/video-processing.queue';
import { SWEEP_STUCK_VIDEOS_JOB } from '../videos/videos.constants';
import { FfmpegService, type ProbeResult } from './ffmpeg.service';
import { StuckVideosSweeper } from './stuck-videos.sweeper';
import {
  computeThumbnailPosition,
  isFinalAttempt,
  VideoProcessor,
} from './video.processor';
import { ProbeFailedError, ThumbnailFailedError } from './worker.errors';

const VIDEO_ID = '9b2f7c1e-3a4d-4e5f-8a6b-7c8d9e0f1a2b';
const PUBLIC_ID = 'aB3dE5fG7hJ';
const SIGNED_URL = 'http://minio:9000/bucket/videos/aB3dE5fG7hJ?X-Amz=sig';
const URL_TTL_SECONDS = 1800;

function buildVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: VIDEO_ID,
    public_id: PUBLIC_ID,
    storage_key: `videos/${PUBLIC_ID}`,
    declared_mime_type: 'video/mp4',
    processing_status: VideoProcessingStatus.PROCESSING,
    ...overrides,
  } as Video;
}

function buildProbe(overrides: {
  formatName?: string;
  majorBrand?: string;
  duration?: string;
  video?: string | null;
  audio?: string | null;
}): ProbeResult {
  const {
    formatName = 'mov,mp4,m4a,3gp,3g2,mj2',
    majorBrand = 'isom',
    duration = '42.5',
    video = 'h264',
    audio = 'aac',
  } = overrides;
  return {
    format: {
      format_name: formatName,
      duration,
      size: '5242880',
      bit_rate: '987654',
      tags: { major_brand: majorBrand },
    },
    streams: [
      ...(video
        ? [
            {
              codec_type: 'video',
              codec_name: video,
              width: 1920,
              height: 1080,
            },
          ]
        : []),
      ...(audio ? [{ codec_type: 'audio', codec_name: audio }] : []),
    ],
  };
}

function buildJob(
  overrides: Partial<Job<ProcessVideoJobData>> = {},
): Job<ProcessVideoJobData> {
  return {
    data: { videoId: VIDEO_ID },
    attemptsMade: 0,
    opts: { attempts: 3 },
    ...overrides,
  } as Job<ProcessVideoJobData>;
}

describe('VideoProcessor', () => {
  let processor: VideoProcessor;
  const videoRepository = {
    findOneBy: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
  };
  const storageService = {
    presignGet: jest.fn(),
    putObject: jest.fn(),
    deleteObject: jest.fn(),
  };
  const ffmpegService = {
    probe: jest.fn(),
    extractFrame: jest.fn(),
  };
  const stuckVideosSweeper = { sweep: jest.fn() };
  const frame = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

  beforeEach(async () => {
    jest.resetAllMocks();
    videoRepository.findOneBy.mockResolvedValue(buildVideo());
    videoRepository.findOne.mockResolvedValue(buildVideo());
    videoRepository.update.mockResolvedValue({ affected: 1 });
    storageService.presignGet.mockResolvedValue(SIGNED_URL);
    storageService.putObject.mockResolvedValue(undefined);
    storageService.deleteObject.mockResolvedValue(undefined);
    ffmpegService.probe.mockResolvedValue(buildProbe({}));
    ffmpegService.extractFrame.mockResolvedValue(frame);

    const module = await Test.createTestingModule({
      providers: [
        VideoProcessor,
        { provide: getRepositoryToken(VideoEntity), useValue: videoRepository },
        { provide: StorageService, useValue: storageService },
        { provide: FfmpegService, useValue: ffmpegService },
        { provide: StuckVideosSweeper, useValue: stuckVideosSweeper },
        {
          provide: storageConfig.KEY,
          useValue: { urlTtlSeconds: URL_TTL_SECONDS },
        },
      ],
    }).compile();
    processor = module.get(VideoProcessor);
  });

  describe('process', () => {
    it('should hand a sweep-stuck-videos job to the sweeper without touching any video', async () => {
      await processor.process(
        buildJob({ name: SWEEP_STUCK_VIDEOS_JOB, data: undefined }),
      );

      expect(stuckVideosSweeper.sweep).toHaveBeenCalledTimes(1);
      expect(videoRepository.findOneBy).not.toHaveBeenCalled();
    });

    it('probes and extracts the frame from an internal signed URL', async () => {
      await processor.process(buildJob());

      expect(storageService.presignGet).toHaveBeenCalledWith(
        `videos/${PUBLIC_ID}`,
        { public: false, expiresIn: URL_TTL_SECONDS },
      );
      expect(ffmpegService.probe).toHaveBeenCalledWith(SIGNED_URL);
      expect(ffmpegService.extractFrame).toHaveBeenCalledWith(
        SIGNED_URL,
        expect.any(Number),
      );
    });

    it('stores the probed metadata, guarded by the processing status', async () => {
      await processor.process(buildJob());

      expect(videoRepository.update).toHaveBeenNthCalledWith(
        1,
        { id: VIDEO_ID, processing_status: VideoProcessingStatus.PROCESSING },
        {
          duration_seconds: '42.500',
          width: 1920,
          height: 1080,
          video_codec: 'h264',
          audio_codec: 'aac',
          container: 'mp4',
          bitrate: '987654',
          size_bytes: '5242880',
        },
      );
    });

    it('uploads the JPEG to thumbnails/{public_id}.jpg and marks the video ready', async () => {
      await processor.process(buildJob());

      expect(storageService.putObject).toHaveBeenCalledWith(
        `thumbnails/${PUBLIC_ID}.jpg`,
        frame,
        'image/jpeg',
      );
      expect(videoRepository.update).toHaveBeenLastCalledWith(
        { id: VIDEO_ID, processing_status: VideoProcessingStatus.PROCESSING },
        {
          thumbnail_key: `thumbnails/${PUBLIC_ID}.jpg`,
          processing_status: VideoProcessingStatus.READY,
        },
      );
    });

    it('is a no-op for a video that is already ready', async () => {
      videoRepository.findOneBy.mockResolvedValue(
        buildVideo({ processing_status: VideoProcessingStatus.READY }),
      );

      await processor.process(buildJob());

      expect(ffmpegService.probe).not.toHaveBeenCalled();
      expect(storageService.putObject).not.toHaveBeenCalled();
      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it('is a no-op when the video no longer exists', async () => {
      videoRepository.findOneBy.mockResolvedValue(null);

      await processor.process(buildJob());

      expect(ffmpegService.probe).not.toHaveBeenCalled();
      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it('wraps an ffprobe error in ProbeFailedError (retryable)', async () => {
      ffmpegService.probe.mockRejectedValue(new Error('ffprobe exited'));

      const result = processor.process(buildJob());

      await expect(result).rejects.toBeInstanceOf(ProbeFailedError);
      await expect(result).rejects.not.toBeInstanceOf(UnrecoverableError);
      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it('wraps a frame extraction error in ThumbnailFailedError', async () => {
      ffmpegService.extractFrame.mockRejectedValue(new Error('ffmpeg exited'));

      await expect(processor.process(buildJob())).rejects.toBeInstanceOf(
        ThumbnailFailedError,
      );
    });

    it('wraps a thumbnail upload error in ThumbnailFailedError', async () => {
      storageService.putObject.mockRejectedValue(new Error('S3 down'));

      await expect(processor.process(buildJob())).rejects.toBeInstanceOf(
        ThumbnailFailedError,
      );
    });

    describe('format allowlist', () => {
      it.each([
        ['MP4 H.264 + AAC', buildProbe({}), 'mp4'],
        ['MP4 H.264 without audio', buildProbe({ audio: null }), 'mp4'],
        [
          'WebM VP9 + Opus',
          buildProbe({
            formatName: 'matroska,webm',
            video: 'vp9',
            audio: 'opus',
          }),
          'webm',
        ],
        [
          'WebM VP8 + Vorbis',
          buildProbe({
            formatName: 'matroska,webm',
            video: 'vp8',
            audio: 'vorbis',
          }),
          'webm',
        ],
      ])('accepts %s', async (_label, probe, container) => {
        videoRepository.findOneBy.mockResolvedValue(
          buildVideo({ declared_mime_type: `video/${container}` }),
        );
        ffmpegService.probe.mockResolvedValue(probe);

        await processor.process(buildJob());

        expect(videoRepository.update).toHaveBeenNthCalledWith(
          1,
          expect.anything(),
          expect.objectContaining({ container }),
        );
        expect(storageService.putObject).toHaveBeenCalled();
      });

      it.each([
        [
          'Matroska HEVC declared as MP4',
          buildProbe({
            formatName: 'matroska,webm',
            video: 'hevc',
            audio: 'aac',
          }),
        ],
        ['MP4 with HEVC video', buildProbe({ video: 'hevc' })],
        ['MP4 with Opus audio', buildProbe({ audio: 'opus' })],
        [
          'WebM with H.264 video',
          buildProbe({
            formatName: 'matroska,webm',
            video: 'h264',
            audio: 'opus',
          }),
        ],
        ['QuickTime MOV with H.264/AAC', buildProbe({ majorBrand: 'qt  ' })],
        ['AVI', buildProbe({ formatName: 'avi' })],
        ['audio-only MP4', buildProbe({ video: null })],
      ])(
        'rejects %s as UNSUPPORTED_FORMAT without retry',
        async (_label, probe) => {
          ffmpegService.probe.mockResolvedValue(probe);

          await expect(processor.process(buildJob())).rejects.toBeInstanceOf(
            UnrecoverableError,
          );

          expect(videoRepository.update).toHaveBeenCalledTimes(1);
          expect(videoRepository.update).toHaveBeenCalledWith(
            {
              id: VIDEO_ID,
              processing_status: VideoProcessingStatus.PROCESSING,
            },
            {
              processing_status: VideoProcessingStatus.FAILED,
              failure_reason: VideoFailureReason.UNSUPPORTED_FORMAT,
            },
          );
          expect(ffmpegService.extractFrame).not.toHaveBeenCalled();
        },
      );
    });

    describe('declared MIME type', () => {
      const webmProbe = buildProbe({
        formatName: 'matroska,webm',
        video: 'vp9',
        audio: 'opus',
      });

      it.each([
        ['a WebM declared as video/mp4', webmProbe, 'video/mp4'],
        ['an MP4 declared as video/webm', buildProbe({}), 'video/webm'],
      ])(
        'should reject %s as UNSUPPORTED_FORMAT without retry',
        async (_label, probe, declaredMimeType) => {
          videoRepository.findOneBy.mockResolvedValue(
            buildVideo({ declared_mime_type: declaredMimeType }),
          );
          ffmpegService.probe.mockResolvedValue(probe);

          await expect(processor.process(buildJob())).rejects.toBeInstanceOf(
            UnrecoverableError,
          );

          expect(videoRepository.update).toHaveBeenCalledTimes(1);
          expect(videoRepository.update).toHaveBeenCalledWith(
            {
              id: VIDEO_ID,
              processing_status: VideoProcessingStatus.PROCESSING,
            },
            {
              processing_status: VideoProcessingStatus.FAILED,
              failure_reason: VideoFailureReason.UNSUPPORTED_FORMAT,
            },
          );
          expect(ffmpegService.extractFrame).not.toHaveBeenCalled();
          expect(storageService.putObject).not.toHaveBeenCalled();
        },
      );

      it.each([
        ['an MP4 declared as video/mp4', buildProbe({}), 'video/mp4'],
        ['a WebM declared as video/webm', webmProbe, 'video/webm'],
      ])('should take %s to ready', async (_label, probe, declaredMimeType) => {
        videoRepository.findOneBy.mockResolvedValue(
          buildVideo({ declared_mime_type: declaredMimeType }),
        );
        ffmpegService.probe.mockResolvedValue(probe);

        await processor.process(buildJob());

        expect(videoRepository.update).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({
            processing_status: VideoProcessingStatus.READY,
          }),
        );
      });
    });

    describe('thumbnail position', () => {
      it.each([
        ['10% of the duration', '42.5', 4.25],
        ['capped at 10 s', '3600', 10],
        ['frame 0 under 1 s', '0.8', 0],
        ['frame 0 without a known duration', 'N/A', 0],
      ])('takes the frame at %s', async (_label, duration, expected) => {
        ffmpegService.probe.mockResolvedValue(buildProbe({ duration }));

        await processor.process(buildJob());

        const [, atSeconds] = ffmpegService.extractFrame.mock.calls[0] as [
          string,
          number,
        ];
        expect(atSeconds).toBeCloseTo(expected, 6);
      });
    });
  });

  describe('onFailed', () => {
    it('should ignore a failed sweep-stuck-videos job', async () => {
      await processor.onFailed(
        buildJob({
          name: SWEEP_STUCK_VIDEOS_JOB,
          data: undefined,
          attemptsMade: 1,
          opts: {},
        }),
        new Error('redis down'),
      );

      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it.each([
      [
        'ProbeFailedError',
        new ProbeFailedError(new Error('x')),
        VideoFailureReason.PROBE_FAILED,
      ],
      [
        'ThumbnailFailedError',
        new ThumbnailFailedError(new Error('x')),
        VideoFailureReason.THUMBNAIL_FAILED,
      ],
      [
        'an unexpected error',
        new Error('db down'),
        VideoFailureReason.PROBE_FAILED,
      ],
    ])(
      'marks the video failed after the last attempt of %s',
      async (_label, error, reason) => {
        await processor.onFailed(buildJob({ attemptsMade: 3 }), error);

        expect(videoRepository.update).toHaveBeenCalledWith(
          { id: VIDEO_ID, processing_status: VideoProcessingStatus.PROCESSING },
          {
            processing_status: VideoProcessingStatus.FAILED,
            failure_reason: reason,
          },
        );
      },
    );

    it('leaves the video processing while attempts remain', async () => {
      await processor.onFailed(
        buildJob({ attemptsMade: 1 }),
        new ProbeFailedError(new Error('x')),
      );

      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it('does not overwrite the reason of an unrecoverable format rejection', async () => {
      await processor.onFailed(
        buildJob({ attemptsMade: 1 }),
        new UnrecoverableError('unsupported'),
      );

      expect(videoRepository.update).not.toHaveBeenCalled();
    });

    it('does not throw when recording the failure fails', async () => {
      videoRepository.update.mockRejectedValue(new Error('db down'));

      await expect(
        processor.onFailed(
          buildJob({ attemptsMade: 3 }),
          new ProbeFailedError(new Error('x')),
        ),
      ).resolves.toBeUndefined();
    });

    it('should do nothing when the video no longer exists', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await processor.onFailed(
        buildJob({ attemptsMade: 3 }),
        new ProbeFailedError(new Error('x')),
      );

      expect(videoRepository.update).not.toHaveBeenCalled();
      expect(storageService.deleteObject).not.toHaveBeenCalled();
    });
  });

  describe('failed cleanup', () => {
    const objectKey = `videos/${PUBLIC_ID}`;
    const thumbnailKey = `thumbnails/${PUBLIC_ID}.jpg`;

    /** Each terminal path of the processor, run to the `failed` update. */
    const failurePaths: [string, () => Promise<unknown>][] = [
      [
        'UNSUPPORTED_FORMAT (allowlist)',
        () => {
          ffmpegService.probe.mockResolvedValue(buildProbe({ video: 'hevc' }));
          return processor.process(buildJob()).catch(() => undefined);
        },
      ],
      [
        'UNSUPPORTED_FORMAT (declared MIME type)',
        () => {
          videoRepository.findOneBy.mockResolvedValue(
            buildVideo({ declared_mime_type: 'video/webm' }),
          );
          return processor.process(buildJob()).catch(() => undefined);
        },
      ],
      [
        'PROBE_FAILED',
        () =>
          processor.onFailed(
            buildJob({ attemptsMade: 3 }),
            new ProbeFailedError(new Error('x')),
          ),
      ],
      [
        'THUMBNAIL_FAILED',
        () =>
          processor.onFailed(
            buildJob({ attemptsMade: 3 }),
            new ThumbnailFailedError(new Error('x')),
          ),
      ],
    ];

    it.each(failurePaths)(
      'should delete the object and the thumbnail after %s',
      async (_label, fail) => {
        await fail();

        expect(storageService.deleteObject).toHaveBeenCalledTimes(2);
        expect(storageService.deleteObject).toHaveBeenCalledWith(objectKey);
        expect(storageService.deleteObject).toHaveBeenCalledWith(thumbnailKey);
        // The status is written before anything is deleted
        expect(videoRepository.update.mock.invocationCallOrder[0]).toBeLessThan(
          storageService.deleteObject.mock.invocationCallOrder[0],
        );
      },
    );

    it.each(failurePaths)(
      'should not delete anything after %s when the update affects no row',
      async (_label, fail) => {
        videoRepository.update.mockResolvedValue({ affected: 0 });

        await fail();

        expect(storageService.deleteObject).not.toHaveBeenCalled();
      },
    );

    it('should keep the failed status and still try the thumbnail when deleting the object fails', async () => {
      storageService.deleteObject.mockRejectedValueOnce(new Error('s3 down'));

      await expect(
        processor.onFailed(
          buildJob({ attemptsMade: 3 }),
          new ProbeFailedError(new Error('x')),
        ),
      ).resolves.toBeUndefined();

      expect(videoRepository.update).toHaveBeenCalledTimes(1);
      expect(videoRepository.update).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          processing_status: VideoProcessingStatus.FAILED,
        }),
      );
      expect(storageService.deleteObject).toHaveBeenCalledWith(thumbnailKey);
    });

    it('should still reject UNSUPPORTED_FORMAT as unrecoverable when the delete fails', async () => {
      ffmpegService.probe.mockResolvedValue(buildProbe({ video: 'hevc' }));
      storageService.deleteObject.mockRejectedValue(new Error('s3 down'));

      await expect(processor.process(buildJob())).rejects.toBeInstanceOf(
        UnrecoverableError,
      );

      expect(videoRepository.update).toHaveBeenCalledTimes(1);
    });
  });
});

describe('computeThumbnailPosition', () => {
  it('returns 0 for null', () => {
    expect(computeThumbnailPosition(null)).toBe(0);
  });

  it('returns 0.1 s for exactly 1 s', () => {
    expect(computeThumbnailPosition(1)).toBeCloseTo(0.1, 6);
  });
});

describe('isFinalAttempt', () => {
  it('treats a job without attempts option as single-attempt', () => {
    const job = { attemptsMade: 1, opts: {} } as Job;

    expect(isFinalAttempt(job)).toBe(true);
  });
});
