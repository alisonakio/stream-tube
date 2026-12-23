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
import { Repository } from 'typeorm';
import queueConfig from '../config/queue.config';
import { isNoSuchUploadError } from '../storage/storage.errors';
import { StorageService } from '../storage/storage.service';
import {
  Video,
  VideoFailureReason,
  VideoProcessingStatus,
} from '../videos/entities/video.entity';
import {
  enqueueProcessVideo,
  type ProcessVideoJobData,
} from '../videos/video-processing.queue';
import {
  SWEEP_STUCK_VIDEOS_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../videos/videos.constants';
import { deleteFailedVideoFiles } from './video-files.cleanup';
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
    private readonly processingQueue: Queue<ProcessVideoJobData>,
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
    for await (const video of this.findStale(
      VideoProcessingStatus.UPLOADING,
      cutoff,
    )) {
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
      const { affected } = await this.videoRepository.update(
        { id: video.id, processing_status: VideoProcessingStatus.UPLOADING },
        {
          processing_status: VideoProcessingStatus.FAILED,
          failure_reason: VideoFailureReason.UPLOAD_ABANDONED,
          multipart_upload_id: null,
        },
      );
      // The upload may have been completed in the storage without the
      // status ever leaving `uploading`: that object would be orphaned
      if (affected && (await this.hasStoredObject(video))) {
        await deleteFailedVideoFiles(this.storageService, this.logger, video);
      }
    }
  }

  private async hasStoredObject(video: StaleVideo): Promise<boolean> {
    try {
      return (await this.storageService.headObject(video.storage_key)) !== null;
    } catch (error) {
      // Background task: the video is already `failed`; only the cleanup is lost
      this.logger.error(
        `Could not check the object of failed video ${video.id}`,
        error instanceof Error ? error.stack : String(error),
      );
      return false;
    }
  }

  private async recoverStuckProcessing(now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - this.config.processingWindowMs);
    for await (const video of this.findStale(
      VideoProcessingStatus.PROCESSING,
      cutoff,
    )) {
      const state = await this.processingQueue.getJobState(video.id);

      if (PENDING_JOB_STATES.has(state)) {
        continue;
      }
      if (state === 'failed') {
        const { affected } = await this.videoRepository.update(
          { id: video.id, processing_status: VideoProcessingStatus.PROCESSING },
          {
            processing_status: VideoProcessingStatus.FAILED,
            failure_reason: VideoFailureReason.PROCESSING_TIMEOUT,
          },
        );
        if (affected) {
          await deleteFailedVideoFiles(this.storageService, this.logger, video);
        }
        continue;
      }
      // A leftover completed job would swallow the publish (same jobId)
      if (state === 'completed') {
        await this.processingQueue.remove(video.id);
      }
      this.logger.warn(`Re-publishing processing of video ${video.id}`);
      await enqueueProcessVideo(this.processingQueue, video.id);
    }
  }

  /**
   * Walks every candidate page by page, keyset on (`updated_at`, `id`). The
   * cursor also moves past the rows the sweep skips (job still pending, abort
   * failing), so they can never fill a page and starve the rest.
   */
  private async *findStale(
    status: VideoProcessingStatus,
    cutoff: Date,
  ): AsyncGenerator<StaleVideo> {
    let cursor: { updatedAt: string; id: string } | null = null;

    for (;;) {
      const query = this.videoRepository
        .createQueryBuilder('video')
        // The sweep only needs what it aborts, updates, deletes and
        // re-publishes by
        .select('video.id', 'id')
        .addSelect('video.public_id', 'public_id')
        .addSelect('video.storage_key', 'storage_key')
        .addSelect('video.multipart_upload_id', 'multipart_upload_id')
        // As text the cursor keeps the microseconds a JS Date would drop
        .addSelect('CAST(video.updated_at AS text)', 'cursor_updated_at')
        .where('video.processing_status = :status', { status })
        .andWhere('video.updated_at < :cutoff', { cutoff })
        .orderBy('video.updated_at', 'ASC')
        .addOrderBy('video.id', 'ASC')
        .limit(SWEEP_BATCH_SIZE);
      if (cursor) {
        query.andWhere(
          '(video.updated_at, video.id) > (CAST(:cursorUpdatedAt AS timestamptz), CAST(:cursorId AS uuid))',
          { cursorUpdatedAt: cursor.updatedAt, cursorId: cursor.id },
        );
      }

      const rows = await query.getRawMany<StaleVideoRow>();
      for (const row of rows) {
        yield {
          id: row.id,
          public_id: row.public_id,
          storage_key: row.storage_key,
          multipart_upload_id: row.multipart_upload_id,
        };
      }
      if (rows.length < SWEEP_BATCH_SIZE) {
        return;
      }
      const last = rows[rows.length - 1];
      cursor = { updatedAt: last.cursor_updated_at, id: last.id };
    }
  }
}

/** What the sweep reads of a stale video. */
type StaleVideo = Pick<
  Video,
  'id' | 'public_id' | 'storage_key' | 'multipart_upload_id'
>;

interface StaleVideoRow extends StaleVideo {
  cursor_updated_at: string;
}
