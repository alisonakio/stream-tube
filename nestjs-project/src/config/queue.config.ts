import { registerAs } from '@nestjs/config';

export default registerAs('queue', () => ({
  host: process.env.REDIS_HOST!,
  port: parseInt(process.env.REDIS_PORT!, 10),
  // Tests use their own prefix so they do not compete for jobs with video-worker.
  prefix: process.env.QUEUE_PREFIX || 'bull',
}));
