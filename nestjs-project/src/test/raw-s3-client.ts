import { S3Client } from '@aws-sdk/client-s3';
import type { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';

/**
 * Plain S3 client on the internal endpoint, for tests that inspect or seed
 * the bucket behind StorageService's back.
 */
export function createRawS3Client(
  config: ConfigType<typeof storageConfig> = storageConfig(),
): S3Client {
  return new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKey,
      secretAccessKey: config.secretKey,
    },
  });
}
