import { getSharedConfigToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import type { QueueOptions } from 'bullmq';
import { AppModule } from './app.module';

describe('AppModule', () => {
  it('should compile with the BullMQ root connection built from queue config', async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    const options = module.get<QueueOptions>(getSharedConfigToken());
    expect(options.connection).toEqual({
      host: process.env.REDIS_HOST,
      port: Number(process.env.REDIS_PORT),
    });
    expect(options.prefix).toBe(process.env.QUEUE_PREFIX ?? 'bull');

    await module.close();
  });
});
