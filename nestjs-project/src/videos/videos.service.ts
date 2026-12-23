import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import { isPgUniqueViolationOnColumn } from '../common/database/pg-errors';
import { StorageService } from '../storage/storage.service';
import type { CreateVideoDto } from './dto/create-video.dto';
import type { InitiateUploadResponseDto } from './dto/initiate-upload-response.dto';
import type { PartUrlsResponseDto } from './dto/part-urls.dto';
import { Video, VideoProcessingStatus } from './entities/video.entity';
import {
  InvalidUploadStateException,
  PartNumberOutOfRangeException,
  VideoNotFoundException,
} from './exceptions/video.exceptions';
import { generatePublicId } from './public-id.util';
import {
  PUBLIC_ID_MAX_ATTEMPTS,
  PUBLIC_ID_PATTERN,
  UPLOAD_PART_SIZE_BYTES,
  UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
  VIDEO_STORAGE_KEY_PREFIX,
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

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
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
      // Without an upload id the draft can never receive bytes: drop it
      await this.videoRepository.delete(video.id);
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
    if (video.processing_status !== VideoProcessingStatus.UPLOADING) {
      throw new InvalidUploadStateException();
    }

    const uploadId = video.multipart_upload_id;
    if (!uploadId) {
      // initiateUpload never leaves an uploading video without an upload id
      throw new Error(`Video ${video.id} is uploading without an upload id`);
    }

    const partCount = computePartCount(Number(video.declared_size_bytes));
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
          UPLOAD_PART_URL_EXPIRES_IN_SECONDS,
        ),
      })),
    );

    return { parts, expires_in: UPLOAD_PART_URL_EXPIRES_IN_SECONDS };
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
