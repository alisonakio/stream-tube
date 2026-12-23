import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { type Job, UnrecoverableError } from 'bullmq';
import { Repository } from 'typeorm';
import storageConfig from '../config/storage.config';
import { StorageService } from '../storage/storage.service';
import {
  Video,
  VideoFailureReason,
  VideoProcessingStatus,
} from '../videos/entities/video.entity';
import {
  SWEEP_STUCK_VIDEOS_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../videos/videos.constants';
import type { ProcessVideoJobData } from '../videos/video-processing.queue';
import { FfmpegService, type ProbeResult } from './ffmpeg.service';
import { StuckVideosSweeper } from './stuck-videos.sweeper';
import {
  type AcceptedFormat,
  matchAllowedFormat,
  matchesDeclaredMimeType,
} from './video-format';
import {
  buildThumbnailKey,
  deleteFailedVideoFiles,
} from './video-files.cleanup';
import {
  THUMBNAIL_CONTENT_TYPE,
  THUMBNAIL_MAX_POSITION_SECONDS,
  THUMBNAIL_MIN_DURATION_SECONDS,
  THUMBNAIL_POSITION_RATIO,
} from './worker.constants';
import { ProbeFailedError, ThumbnailFailedError } from './worker.errors';

/** Second of the video the thumbnail frame is taken from. */
export function computeThumbnailPosition(
  durationSeconds: number | null,
): number {
  if (
    durationSeconds === null ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds < THUMBNAIL_MIN_DURATION_SECONDS
  ) {
    return 0;
  }
  return Math.min(
    durationSeconds * THUMBNAIL_POSITION_RATIO,
    THUMBNAIL_MAX_POSITION_SECONDS,
  );
}

/** Whether BullMQ will not retry this job anymore after a retryable error. */
export function isFinalAttempt(job: Job): boolean {
  // The 'failed' event fires after attemptsMade already counts this attempt
  return job.attemptsMade >= (job.opts.attempts ?? 1);
}

function parseNumber(value: string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseInteger(value: string | undefined): string | null {
  return value !== undefined && /^\d+$/.test(value) ? value : null;
}

/**
 * Consumes `process-video` jobs: probes the upload straight from the storage,
 * checks it against the format allowlist, stores its metadata and generates
 * the thumbnail, leaving the video `ready` or `failed`. `sweep-stuck-videos`
 * jobs go to the sweeper.
 */
@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly ffmpegService: FfmpegService,
    private readonly stuckVideosSweeper: StuckVideosSweeper,
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    super();
  }

  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    // One worker per queue: the sweep's repeatable job shares this consumer
    if (job.name === SWEEP_STUCK_VIDEOS_JOB) {
      await this.stuckVideosSweeper.sweep();
      return;
    }
    const video = await this.videoRepository.findOneBy({
      id: job.data.videoId,
    });
    if (!video) {
      this.logger.warn(`Video ${job.data.videoId} no longer exists; skipping`);
      return;
    }
    // Redelivered or repeated jobs must not touch a finished video
    if (video.processing_status !== VideoProcessingStatus.PROCESSING) {
      this.logger.log(
        `Video ${video.id} is ${video.processing_status}; skipping`,
      );
      return;
    }

    // Internal endpoint: ffprobe/ffmpeg run inside the Compose network
    const url = await this.storageService.presignGet(video.storage_key, {
      public: false,
      expiresIn: this.config.urlTtlSeconds,
    });

    const probe = await this.probe(url);
    const format = matchAllowedFormat(probe);
    if (!format) {
      await this.failAndCleanUp(video, VideoFailureReason.UNSUPPORTED_FORMAT);
      throw new UnrecoverableError(
        `Video ${video.id} is outside the format allowlist`,
      );
    }
    if (!matchesDeclaredMimeType(format.container, video.declared_mime_type)) {
      await this.failAndCleanUp(video, VideoFailureReason.UNSUPPORTED_FORMAT);
      throw new UnrecoverableError(
        `Video ${video.id} is ${format.container} but was declared ${video.declared_mime_type}`,
      );
    }

    const durationSeconds = parseNumber(probe.format.duration);
    await this.saveMetadata(video.id, probe, format, durationSeconds);

    const thumbnailKey = buildThumbnailKey(video.public_id);
    await this.generateThumbnail(
      url,
      computeThumbnailPosition(durationSeconds),
      thumbnailKey,
    );

    await this.videoRepository.update(
      { id: video.id, processing_status: VideoProcessingStatus.PROCESSING },
      {
        thumbnail_key: thumbnailKey,
        processing_status: VideoProcessingStatus.READY,
      },
    );
  }

  /** Records the failure once BullMQ gives up on the job. */
  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    error: Error,
  ): Promise<void> {
    // Sweep jobs carry no video; the next scheduled run simply retries.
    // Format rejections (UnrecoverableError) already stored their reason.
    if (
      !job ||
      job.name === SWEEP_STUCK_VIDEOS_JOB ||
      error instanceof UnrecoverableError ||
      !isFinalAttempt(job)
    ) {
      return;
    }
    const reason =
      error instanceof ThumbnailFailedError
        ? VideoFailureReason.THUMBNAIL_FAILED
        : VideoFailureReason.PROBE_FAILED;
    try {
      const video = await this.videoRepository.findOne({
        select: { id: true, public_id: true, storage_key: true },
        where: { id: job.data.videoId },
      });
      if (!video) {
        this.logger.warn(`Video ${job.data.videoId} no longer exists`);
        return;
      }
      await this.failAndCleanUp(video, reason);
    } catch (markError) {
      // Event handler: rethrowing would only crash the worker; the sweep
      // still finds the video stuck in `processing`
      this.logger.error(
        `Could not mark video ${job.data.videoId} as failed`,
        markError instanceof Error ? markError.stack : String(markError),
      );
    }
  }

  private async probe(url: string): Promise<ProbeResult> {
    try {
      return await this.ffmpegService.probe(url);
    } catch (error) {
      throw new ProbeFailedError(error);
    }
  }

  private async generateThumbnail(
    url: string,
    atSeconds: number,
    key: string,
  ): Promise<void> {
    try {
      const frame = await this.ffmpegService.extractFrame(url, atSeconds);
      await this.storageService.putObject(key, frame, THUMBNAIL_CONTENT_TYPE);
    } catch (error) {
      throw new ThumbnailFailedError(error);
    }
  }

  private async saveMetadata(
    videoId: string,
    probe: ProbeResult,
    format: AcceptedFormat,
    durationSeconds: number | null,
  ): Promise<void> {
    await this.videoRepository.update(
      { id: videoId, processing_status: VideoProcessingStatus.PROCESSING },
      {
        duration_seconds:
          durationSeconds === null ? null : durationSeconds.toFixed(3),
        width: format.videoStream.width ?? null,
        height: format.videoStream.height ?? null,
        video_codec: format.videoCodec,
        audio_codec: format.audioCodec,
        container: format.container,
        bitrate: parseInteger(probe.format.bit_rate),
        size_bytes: parseInteger(probe.format.size),
      },
    );
  }

  /**
   * Marks the video `failed` and deletes its files. Only the call whose
   * status-guarded update wins deletes them: when it affects no row another
   * path already moved the video on, and the files may still be in use.
   */
  private async failAndCleanUp(
    video: Pick<Video, 'id' | 'public_id' | 'storage_key'>,
    reason: VideoFailureReason,
  ): Promise<void> {
    const { affected } = await this.videoRepository.update(
      { id: video.id, processing_status: VideoProcessingStatus.PROCESSING },
      {
        processing_status: VideoProcessingStatus.FAILED,
        failure_reason: reason,
      },
    );
    if (!affected) {
      return;
    }
    await deleteFailedVideoFiles(this.storageService, this.logger, video);
  }
}
