import { ApiProperty } from '@nestjs/swagger';
import {
  VideoProcessingStatus,
  VideoPublicationStatus,
} from '../entities/video.entity';

export class InitiateUploadResponseDto {
  @ApiProperty({
    description: "The video's public id, used in every /videos/:id URL",
    example: 'aB3dE5gH7jK',
  })
  id: string;

  @ApiProperty({ example: 'Minhas férias' })
  title: string;

  @ApiProperty({
    enum: VideoProcessingStatus,
    example: VideoProcessingStatus.UPLOADING,
  })
  processing_status: VideoProcessingStatus;

  @ApiProperty({
    enum: VideoPublicationStatus,
    example: VideoPublicationStatus.DRAFT,
  })
  publication_status: VideoPublicationStatus;

  @ApiProperty({
    description: 'Size of every part except the last one',
    example: 16777216,
  })
  part_size_bytes: number;

  @ApiProperty({
    description:
      'Number of parts to upload: ceil(size_bytes / part_size_bytes)',
    example: 4,
  })
  part_count: number;
}
