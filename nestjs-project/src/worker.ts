import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker/worker.module';

/** Entrypoint of the video-worker: an application context, no HTTP server. */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  // Close BullMQ workers and DB connections cleanly on `docker compose stop`
  app.enableShutdownHooks();
  Logger.log('Video worker started', 'Worker');
}
void bootstrap();
