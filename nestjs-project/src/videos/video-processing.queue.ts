import type { Queue } from 'bullmq';
import {
  PROCESS_VIDEO_JOB,
  PROCESS_VIDEO_JOB_OPTIONS,
} from './videos.constants';

/** Payload of the `process-video` job. */
export interface ProcessVideoJobData {
  videoId: string;
}

/**
 * Publishes the `process-video` job. The video id doubles as the `jobId`, so a
 * repeat publish while the job is still pending is deduplicated by BullMQ.
 */
export async function enqueueProcessVideo(
  queue: Queue<ProcessVideoJobData>,
  videoId: string,
): Promise<void> {
  await queue.add(
    PROCESS_VIDEO_JOB,
    { videoId },
    { ...PROCESS_VIDEO_JOB_OPTIONS, jobId: videoId },
  );
}
