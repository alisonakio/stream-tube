import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import { isPgUniqueViolationOnColumn } from '../common/database/pg-errors';
import storageConfig from '../config/storage.config';
import {
  describeStorageError,
  isNoSuchUploadError,
  isRejectedPartsError,
} from '../storage/storage.errors';
import {
  type CompletedPart,
  type ObjectMetadata,
  StorageService,
} from '../storage/storage.service';
import type { CompleteUploadResponseDto } from './dto/complete-upload.dto';
import type { CreateVideoDto } from './dto/create-video.dto';
import type { InitiateUploadResponseDto } from './dto/initiate-upload-response.dto';
import type { PartUrlsResponseDto } from './dto/part-urls.dto';
import type { PlaybackUrlResponseDto } from './dto/playback-url-response.dto';
import {
  Video,
  VideoFailureReason,
  VideoProcessingStatus,
} from './entities/video.entity';
import {
  InvalidUploadPartsException,
  InvalidUploadStateException,
  PartNumberOutOfRangeException,
  UploadSizeMismatchException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './exceptions/video.exceptions';
import { generatePublicId } from './public-id.util';
import {
  enqueueProcessVideo,
  type ProcessVideoJobData,
} from './video-processing.queue';
import {
  PUBLIC_ID_MAX_ATTEMPTS,
  PUBLIC_ID_PATTERN,
  UPLOAD_PART_SIZE_BYTES,
  UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
  VIDEO_STORAGE_KEY_PREFIX,
  VIDEO_PROCESSING_QUEUE,
  VIDEO_TITLE_MAX_LENGTH,
} from './videos.constants';

const PUBLIC_ID_COLUMN = 'public_id';

/** File name without its extension, cut to the title column length. */
export function deriveTitle(filename: string): string {
  const dot = filename.lastIndexOf('.');
  const base = (dot > 0 ? filename.slice(0, dot) : filename).trim();
  const title = base.length > 0 ? base : filename.trim();
  // Slice by code points so a character outside the BMP is never split
  return Array.from(title).slice(0, VIDEO_TITLE_MAX_LENGTH).join('');
}

export function computePartCount(sizeBytes: number): number {
  return Math.ceil(sizeBytes / UPLOAD_PART_SIZE_BYTES);
}

/** Every part is full, except the last one, which takes the remainder. */
export function computePartSize(sizeBytes: number, partNumber: number): number {
  return Math.min(
    UPLOAD_PART_SIZE_BYTES,
    sizeBytes - (partNumber - 1) * UPLOAD_PART_SIZE_BYTES,
  );
}

/**
 * `attachment` Content-Disposition carrying the original file name (RFC 6266):
 * an ASCII `filename` fallback for old clients plus the exact name, UTF-8 and
 * percent-encoded, in `filename*`.
 */
export function buildAttachmentDisposition(filename: string): string {
  const fallback = filename
    .normalize('NFKD')
    // Drop the combining marks NFKD split off (é → e)
    .replace(/[\u0300-\u036f]/g, '')
    // Quotes and backslashes would end or escape the quoted-string
    .replace(/["\\]/g, '')
    // Path separators, control and remaining non-ASCII characters
    .replace(/[^\x20-\x7e]|\//g, '_')
    .trim();
  // RFC 5987 attr-char excludes ' ( ) *, which encodeURIComponent leaves as is
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback || 'video'}"; filename*=UTF-8''${encoded}`;
}

/**
 * The multipart upload id of a video that must still be `uploading`; any
 * other status means the upload is no longer open.
 */
function requireUploadingUploadId(video: Video): string {
  if (video.processing_status !== VideoProcessingStatus.UPLOADING) {
    throw new InvalidUploadStateException();
  }
  if (!video.multipart_upload_id) {
    // initiateUpload never leaves an uploading video without an upload id
    throw new Error(`Video ${video.id} is uploading without an upload id`);
  }
  return video.multipart_upload_id;
}

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly processingQueue: Queue<ProcessVideoJobData>,
    @Inject(storageConfig.KEY)
    private readonly storageOptions: ConfigType<typeof storageConfig>,
  ) {}

  /**
   * Pre-registers the video as a draft and opens a multipart upload in the
   * storage. The bytes go client→storage through presigned part URLs.
   */
  async initiateUpload(
    userId: string,
    dto: CreateVideoDto,
  ): Promise<InitiateUploadResponseDto> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) {
      // Every user gets a channel at registration; a missing one is a bug
      throw new Error(`No channel found for user ${userId}`);
    }

    const video = await this.insertDraft(channel.id, dto);

    try {
      video.multipart_upload_id =
        await this.storageService.createMultipartUpload(
          video.storage_key,
          dto.mime_type,
        );
      await this.videoRepository.update(video.id, {
        multipart_upload_id: video.multipart_upload_id,
      });
    } catch (err) {
      if (video.multipart_upload_id) {
        await this.abortOrphanedUpload(
          video.storage_key,
          video.multipart_upload_id,
        );
      }
      // Without an upload id the draft can never receive bytes: drop it
      await this.deleteOrphanedDraft(video.id);
      throw err;
    }

    return {
      id: video.public_id,
      title: video.title,
      processing_status: video.processing_status,
      publication_status: video.publication_status,
      part_size_bytes: UPLOAD_PART_SIZE_BYTES,
      part_count: computePartCount(dto.size_bytes),
    };
  }

  /**
   * Compensation for a failed initiateUpload: frees the multipart upload the
   * storage already opened. A failure here is only logged, so the caller
   * still gets the error that made the initiate fail.
   */
  private async abortOrphanedUpload(
    key: string,
    uploadId: string,
  ): Promise<void> {
    try {
      await this.storageService.abortMultipartUpload(key, uploadId);
    } catch (cleanupErr) {
      this.logger.error(
        `Failed to abort orphaned multipart upload for ${key}: ${cleanupErr instanceof Error ? cleanupErr.name : String(cleanupErr)}`,
      );
    }
  }

  /**
   * Compensation for a failed initiateUpload: drops the draft row. Like the
   * abort above, a failure is only logged so the original error survives.
   */
  private async deleteOrphanedDraft(videoId: string): Promise<void> {
    try {
      await this.videoRepository.delete(videoId);
    } catch (cleanupErr) {
      this.logger.error(
        `Failed to delete orphaned draft video ${videoId}: ${cleanupErr instanceof Error ? cleanupErr.name : String(cleanupErr)}`,
      );
    }
  }

  /**
   * Loads a video the caller owns. Malformed, unknown and foreign ids all
   * answer the same way, so a non-owner cannot tell whether the id exists.
   */
  async findOwnedOrFail(userId: string, publicId: string): Promise<Video> {
    if (!PUBLIC_ID_PATTERN.test(publicId)) throw new VideoNotFoundException();

    const video = await this.videoRepository.findOne({
      where: { public_id: publicId, channel: { user_id: userId } },
    });
    if (!video) throw new VideoNotFoundException();

    return video;
  }

  /** Presigns one UploadPart URL per requested part, on the public endpoint. */
  async signUploadParts(
    userId: string,
    publicId: string,
    partNumbers: number[],
  ): Promise<PartUrlsResponseDto> {
    const video = await this.findOwnedOrFail(userId, publicId);
    const uploadId = requireUploadingUploadId(video);

    const sizeBytes = Number(video.declared_size_bytes);
    const partCount = computePartCount(sizeBytes);
    if (partNumbers.some((n) => n > partCount)) {
      throw new PartNumberOutOfRangeException(partCount);
    }

    const parts = await Promise.all(
      partNumbers.map(async (partNumber) => ({
        part_number: partNumber,
        url: await this.storageService.presignUploadPart(
          video.storage_key,
          uploadId,
          partNumber,
          computePartSize(sizeBytes, partNumber),
          UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
        ),
      })),
    );

    return { parts, expires_in: UPLOAD_PART_URL_EXPIRES_IN_SECONDS };
  }

  /**
   * Closes the multipart upload, checks the final size and hands the video to
   * the worker. Idempotent while `processing`: a repeat only re-publishes the
   * job, which the `jobId` deduplicates.
   */
  async completeUpload(
    userId: string,
    publicId: string,
    parts: CompletedPart[],
  ): Promise<CompleteUploadResponseDto> {
    const video = await this.findOwnedOrFail(userId, publicId);
    const accepted: CompleteUploadResponseDto = {
      id: video.public_id,
      processing_status: VideoProcessingStatus.PROCESSING,
    };

    if (video.processing_status === VideoProcessingStatus.PROCESSING) {
      await enqueueProcessVideo(this.processingQueue, video.id);
      return accepted;
    }
    const uploadId = requireUploadingUploadId(video);

    const object =
      (await this.closeMultipartUpload(video.storage_key, uploadId, parts)) ??
      (await this.storageService.headObject(video.storage_key));
    if (!object) {
      // A completed multipart upload always leaves the object behind
      throw new Error(`Video ${video.id} has no object after completion`);
    }

    const stillUploading = {
      id: video.id,
      processing_status: VideoProcessingStatus.UPLOADING,
    };

    if (object.contentLength !== Number(video.declared_size_bytes)) {
      await this.storageService.deleteObject(video.storage_key);
      // Conditional: an abort or the sweep may have moved the video on. The
      // object is gone either way, so the size error stands
      await this.videoRepository.update(stillUploading, {
        processing_status: VideoProcessingStatus.FAILED,
        failure_reason: VideoFailureReason.SIZE_MISMATCH,
        multipart_upload_id: null,
      });
      throw new UploadSizeMismatchException();
    }

    const { affected } = await this.videoRepository.update(stillUploading, {
      processing_status: VideoProcessingStatus.PROCESSING,
      failure_reason: null,
      multipart_upload_id: null,
    });
    if (!affected) {
      await this.settleLostTransition(video);
      return accepted;
    }

    // Only after the update: a failed publish is recovered by a repeat call
    await enqueueProcessVideo(this.processingQueue, video.id);

    return accepted;
  }

  /**
   * Another call moved the video out of `uploading` between the storage
   * completion and our update. Decides by the current row: a concurrent
   * complete (`processing`) keeps the object and re-publishes the job; an
   * abort (row gone) or the sweep (`failed`) leaves the object orphaned, so
   * it is deleted; a `ready` video keeps its object untouched.
   */
  private async settleLostTransition(video: Video): Promise<void> {
    const current = await this.videoRepository.findOne({
      where: { id: video.id },
    });

    if (current?.processing_status === VideoProcessingStatus.PROCESSING) {
      await enqueueProcessVideo(this.processingQueue, video.id);
      return;
    }

    if (
      !current ||
      current.processing_status === VideoProcessingStatus.FAILED
    ) {
      await this.storageService.deleteObject(video.storage_key);
      throw new InvalidUploadStateException();
    }

    if (current.processing_status === VideoProcessingStatus.READY) {
      throw new InvalidUploadStateException();
    }

    // The update is guarded by `uploading`, so it cannot have missed one
    throw new Error(
      `Video ${video.id} is still uploading after a guarded update missed it`,
    );
  }

  /**
   * Gives up an upload in progress: frees the parts in the storage, then
   * deletes the draft and the object. The object is deleted even when the
   * abort succeeds, because a complete that never reached the row leaves it
   * assembled and the storage may not report the upload as gone.
   */
  async abortUpload(userId: string, publicId: string): Promise<void> {
    const video = await this.findOwnedOrFail(userId, publicId);
    const uploadId = requireUploadingUploadId(video);

    try {
      await this.storageService.abortMultipartUpload(
        video.storage_key,
        uploadId,
      );
    } catch (err) {
      // Already gone: an earlier abort or complete closed the upload
      if (!isNoSuchUploadError(err)) throw err;
    }

    // Row first: the guarded delete locks it and spares the object of a video
    // that left `uploading`. A storage failure rolls it back for a retry
    await this.videoRepository.manager.transaction(async (manager) => {
      const { affected } = await manager.getRepository(Video).delete({
        id: video.id,
        processing_status: VideoProcessingStatus.UPLOADING,
      });
      if (!affected) throw new InvalidUploadStateException();
      // Idempotent: succeeds even when the upload never produced an object
      await this.storageService.deleteObject(video.storage_key);
    });
  }

  /** Short-lived URL to play the original through HTTP Range requests. */
  async getStreamUrl(
    userId: string,
    publicId: string,
  ): Promise<PlaybackUrlResponseDto> {
    const video = await this.findReadyOrFail(userId, publicId);
    return this.presignPlayback(video.storage_key);
  }

  /** Short-lived URL that downloads the original under its upload name. */
  async getDownloadUrl(
    userId: string,
    publicId: string,
  ): Promise<PlaybackUrlResponseDto> {
    const video = await this.findReadyOrFail(userId, publicId);
    return this.presignPlayback(
      video.storage_key,
      buildAttachmentDisposition(video.original_filename),
    );
  }

  private async findReadyOrFail(
    userId: string,
    publicId: string,
  ): Promise<Video> {
    const video = await this.findOwnedOrFail(userId, publicId);
    if (video.processing_status !== VideoProcessingStatus.READY) {
      throw new VideoNotReadyException();
    }
    return video;
  }

  /** Presigns a GET on the public endpoint; the bytes skip the API. */
  private async presignPlayback(
    key: string,
    contentDisposition?: string,
  ): Promise<PlaybackUrlResponseDto> {
    const expiresIn = this.storageOptions.urlTtlSeconds;
    // Taken before signing so the reported expiry never outlives the URL
    const expiresAt = new Date(Date.now() + expiresIn * 1000);
    const url = await this.storageService.presignGet(key, {
      public: true,
      contentDisposition,
      expiresIn,
    });
    return { url, expires_at: expiresAt.toISOString() };
  }

  /**
   * Completes the upload in the storage. `NoSuchUpload` with the object in
   * place means an earlier call completed it without reaching the database;
   * the object metadata read to tell so is returned (otherwise `null`), so
   * the caller does not read it again. Only the codes that say the parts are
   * wrong become `INVALID_UPLOAD_PARTS`; any other failure (network, timeout,
   * 5xx, credentials) propagates, so the client can retry the same call.
   */
  private async closeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedPart[],
  ): Promise<ObjectMetadata | null> {
    try {
      await this.storageService.completeMultipartUpload(key, uploadId, parts);
      return null;
    } catch (err) {
      if (isNoSuchUploadError(err)) {
        const existing = await this.storageService.headObject(key);
        if (existing) return existing;
      }
      if (!isRejectedPartsError(err)) {
        this.logger.error(
          `Storage failed to complete ${key}: ${describeStorageError(err)}`,
        );
        throw err;
      }
      this.logger.warn(
        `Storage rejected completing ${key}: ${describeStorageError(err)}`,
      );
      throw new InvalidUploadPartsException();
    }
  }

  private async insertDraft(
    channelId: string,
    dto: CreateVideoDto,
  ): Promise<Video> {
    for (let attempt = 1; attempt <= PUBLIC_ID_MAX_ATTEMPTS; attempt++) {
      const publicId = generatePublicId();
      try {
        return await this.videoRepository.save(
          this.videoRepository.create({
            public_id: publicId,
            channel_id: channelId,
            title: deriveTitle(dto.filename),
            original_filename: dto.filename,
            declared_size_bytes: String(dto.size_bytes),
            declared_mime_type: dto.mime_type,
            storage_key: `${VIDEO_STORAGE_KEY_PREFIX}${publicId}`,
          }),
        );
      } catch (err) {
        if (!isPgUniqueViolationOnColumn(err, PUBLIC_ID_COLUMN)) throw err;
      }
    }

    throw new Error(
      `Could not generate a unique public_id after ${PUBLIC_ID_MAX_ATTEMPTS} attempts`,
    );
  }
}
