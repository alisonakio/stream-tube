import type { Logger } from '@nestjs/common';
import type { StorageService } from '../storage/storage.service';
import type { Video } from '../videos/entities/video.entity';
import { THUMBNAIL_KEY_PREFIX } from './worker.constants';

/** Where the worker stores the thumbnail of a video. */
export function buildThumbnailKey(publicId: string): string {
  return `${THUMBNAIL_KEY_PREFIX}${publicId}.jpg`;
}

/**
 * Deletes the uploaded object and the thumbnail of a video that became
 * `failed`. Missing keys are fine (S3 deletes are idempotent). A delete that
 * fails is only logged: the status is already `failed` and stays so.
 */
export async function deleteFailedVideoFiles(
  storageService: StorageService,
  logger: Logger,
  video: Pick<Video, 'id' | 'public_id' | 'storage_key'>,
): Promise<void> {
  const keys = [video.storage_key, buildThumbnailKey(video.public_id)];
  for (const key of keys) {
    try {
      await storageService.deleteObject(key);
    } catch (error) {
      // Background task: rethrowing would only crash the worker
      logger.error(
        `Could not delete ${key} of failed video ${video.id}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
