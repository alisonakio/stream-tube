import type { QueueOptions } from 'bullmq';
import { type ConfigType, registerAs } from '@nestjs/config';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

const queueConfig = registerAs('queue', () => ({
  host: process.env.REDIS_HOST!,
  port: parseInt(process.env.REDIS_PORT!, 10),
  // Tests use their own prefix so they do not compete for jobs with video-worker.
  prefix: process.env.QUEUE_PREFIX || 'bull',
  // `updated_at` does not move while parts go up, so the window must cover a
  // whole 10 GiB upload: Joi keeps it at 24h or more.
  uploadWindowMs:
    parseInt(process.env.VIDEO_UPLOAD_WINDOW_HOURS ?? '24', 10) * HOUR_MS,
  processingWindowMs:
    parseInt(process.env.VIDEO_PROCESSING_WINDOW_MINUTES ?? '60', 10) *
    MINUTE_MS,
}));

export default queueConfig;

/** Root BullMQ options (Redis connection and key prefix) for every process. */
export function buildBullRootOptions(
  queue: ConfigType<typeof queueConfig>,
): QueueOptions {
  return {
    connection: { host: queue.host, port: queue.port },
    prefix: queue.prefix,
  };
}
