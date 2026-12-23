import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { VIDEO_PROCESSING_QUEUE } from '../videos/videos.constants';
import { FfmpegService } from './ffmpeg.service';
import { VideoProcessor } from './video.processor';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  it('should compile with config, TypeORM, the video-processing queue, StorageModule and the processor', async () => {
    // Own prefix so this worker never takes jobs from a running video-worker
    process.env.QUEUE_PREFIX = 'test-worker-module';
    const module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    expect(module.get(VideoProcessor)).toBeInstanceOf(VideoProcessor);
    expect(module.get(FfmpegService)).toBeInstanceOf(FfmpegService);
    expect(
      module.get<{ name: string }>(getQueueToken(VIDEO_PROCESSING_QUEUE)).name,
    ).toBe(VIDEO_PROCESSING_QUEUE);
    await module.close();
  }, 30000);
});
