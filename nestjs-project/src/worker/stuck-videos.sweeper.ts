import { InjectQueue } from '@nestjs/bullmq';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { LessThan, Repository } from 'typeorm';
import queueConfig from '../config/queue.config';
import { isNoSuchUploadError } from '../storage/storage.errors';
import { StorageService } from '../storage/storage.service';
import {
  Video,
  VideoFailureReason,
  VideoProcessingStatus,
} from '../videos/entities/video.entity';
import {
  PROCESS_VIDEO_JOB,
  PROCESS_VIDEO_JOB_OPTIONS,
  SWEEP_STUCK_VIDEOS_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../videos/videos.constants';
import type { ProcessVideoJobData } from '../videos/videos.service';
import {
  SWEEP_BATCH_SIZE,
  SWEEP_INTERVAL_MS,
  SWEEP_JOBS_KEPT,
} from './worker.constants';

/** Job states in which the processing job is still going to run. */
const PENDING_JOB_STATES = new Set([
  'active',
  'waiting',
  'delayed',
  'prioritized',
  'waiting-children',
]);

/**
 * Closes the failure loop of TD-11: uploads abandoned past the upload window
 * become `failed`, and `processing` videos past the processing window get
 * their job back or, when it already failed for good, become `failed`.
 * Every update is guarded by the current status, so running it twice (or
 * racing the API/processor) converges to the same state.
 */
@Injectable()
export class StuckVideosSweeper implements OnApplicationBootstrap {
  private readonly logger = new Logger(StuckVideosSweeper.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly processingQueue: Queue,
    @Inject(queueConfig.KEY)
    private readonly config: ConfigType<typeof queueConfig>,
  ) {}

  /** Upsert keeps a single schedule however many workers boot. */
  async onApplicationBootstrap(): Promise<void> {
    await this.processingQueue.upsertJobScheduler(
      SWEEP_STUCK_VIDEOS_JOB,
      { every: SWEEP_INTERVAL_MS },
      {
        name: SWEEP_STUCK_VIDEOS_JOB,
        opts: {
          removeOnComplete: SWEEP_JOBS_KEPT,
          removeOnFail: SWEEP_JOBS_KEPT,
        },
      },
    );
  }

  async sweep(now: Date = new Date()): Promise<void> {
    await this.failAbandonedUploads(now);
    await this.recoverStuckProcessing(now);
  }

  private async failAbandonedUploads(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - this.config.uploadWindowMs);
    const videos = await this.findStale(
      VideoProcessingStatus.UPLOADING,
      cutoff,
    );

    for (const video of videos) {
      if (video.multipart_upload_id) {
        try {
          await this.storageService.abortMultipartUpload(
            video.storage_key,
            video.multipart_upload_id,
          );
        } catch (error) {
          if (!isNoSuchUploadError(error)) {
            // Left in `uploading`: the next sweep tries the abort again
            this.logger.error(
              `Could not abort the upload of video ${video.id}`,
              error instanceof Error ? error.stack : String(error),
            );
            continue;
          }
        }
      }
      await this.videoRepository.update(
        { id: video.id, processing_status: VideoProcessingStatus.UPLOADING },
        {
          processing_status: VideoProcessingStatus.FAILED,
          failure_reason: VideoFailureReason.UPLOAD_ABANDONED,
          multipart_upload_id: null,
        },
      );
    }
  }

  private async recoverStuckProcessing(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - this.config.processingWindowMs);
    const videos = await this.findStale(
      VideoProcessingStatus.PROCESSING,
      cutoff,
    );

    for (const video of videos) {
      const job = await this.processingQueue.getJob(video.id);
      const state = job ? await job.getState() : 'unknown';

      if (PENDING_JOB_STATES.has(state)) {
        continue;
      }
      if (state === 'failed') {
        await this.videoRepository.update(
          { id: video.id, processing_status: VideoProcessingStatus.PROCESSING },
          {
            processing_status: VideoProcessingStatus.FAILED,
            failure_reason: VideoFailureReason.PROCESSING_TIMEOUT,
          },
        );
        continue;
      }
      // A leftover completed job would swallow the publish (same jobId)
      if (job && state === 'completed') {
        await job.remove();
      }
      this.logger.warn(`Re-publishing processing of video ${video.id}`);
      await this.processingQueue.add(
        PROCESS_VIDEO_JOB,
        { videoId: video.id } satisfies ProcessVideoJobData,
        { ...PROCESS_VIDEO_JOB_OPTIONS, jobId: video.id },
      );
    }
  }

  private findStale(
    status: VideoProcessingStatus,
    cutoff: Date,
  ): Promise<Video[]> {
    return this.videoRepository.find({
      where: { processing_status: status, updated_at: LessThan(cutoff) },
      order: { updated_at: 'ASC' },
      take: SWEEP_BATCH_SIZE,
    });
  }
}
