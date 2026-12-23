import { ApiProperty } from '@nestjs/swagger';
import {
  Video,
  VideoProcessingStatus,
  VideoPublicationStatus,
} from '../entities/video.entity';

/** pg returns bigint/numeric columns as strings; the API exposes numbers. */
const toNumberOrNull = (value: string | null): number | null =>
  value === null ? null : Number(value);

/**
 * Status and metadata of a video, as seen by its owner. Internal fields
 * (uuid, storage_key, multipart_upload_id, thumbnail_key) are never exposed.
 */
export class VideoResponseDto {
  @ApiProperty({
    description: "The video's public id, used in every /videos/:id URL",
    example: 'aB3dE5gH7jK',
  })
  id: string;

  @ApiProperty({ example: 'Minhas férias' })
  title: string;

  @ApiProperty({ type: String, nullable: true, example: null })
  description: string | null;

  @ApiProperty({
    enum: VideoProcessingStatus,
    example: VideoProcessingStatus.READY,
  })
  processing_status: VideoProcessingStatus;

  @ApiProperty({
    enum: VideoPublicationStatus,
    example: VideoPublicationStatus.DRAFT,
  })
  publication_status: VideoPublicationStatus;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Why processing failed; set only when processing_status is failed',
    example: null,
  })
  failure_reason: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Duration in seconds; null until ready',
    example: 12.345,
  })
  duration_seconds: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 1920 })
  width: number | null;

  @ApiProperty({ type: Number, nullable: true, example: 1080 })
  height: number | null;

  @ApiProperty({ type: String, nullable: true, example: 'h264' })
  video_codec: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'null for videos without an audio stream',
    example: 'aac',
  })
  audio_codec: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'mp4' })
  container: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Bits per second',
    example: 4500000,
  })
  bitrate: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Real object size in the storage, in bytes',
    example: 7340032,
  })
  size_bytes: number | null;

  @ApiProperty({ type: String, format: 'date-time' })
  created_at: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  updated_at: Date;

  static fromEntity(video: Video): VideoResponseDto {
    return {
      id: video.public_id,
      title: video.title,
      description: video.description,
      processing_status: video.processing_status,
      publication_status: video.publication_status,
      failure_reason: video.failure_reason,
      duration_seconds: toNumberOrNull(video.duration_seconds),
      width: video.width,
      height: video.height,
      video_codec: video.video_codec,
      audio_codec: video.audio_codec,
      container: video.container,
      bitrate: toNumberOrNull(video.bitrate),
      size_bytes: toNumberOrNull(video.size_bytes),
      created_at: video.created_at,
      updated_at: video.updated_at,
    };
  }
}
