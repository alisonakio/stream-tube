import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsInt, IsString, Max, Min } from 'class-validator';
import { IsVideoFilename } from '../validators/is-video-filename.validator';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  MAX_VIDEO_SIZE_BYTES,
  VIDEO_FILENAME_MAX_LENGTH,
} from '../videos.constants';

export class CreateVideoDto {
  /** Original file name, e.g. `Minhas férias.mp4`. Becomes the draft title. 1 to 255 Unicode code points, without control characters. */
  // The custom validator hides the length from the plugin, so it is explicit
  @ApiProperty({ minLength: 1, maxLength: VIDEO_FILENAME_MAX_LENGTH })
  @IsString()
  @IsVideoFilename(VIDEO_FILENAME_MAX_LENGTH)
  filename: string;

  /** File size in bytes (up to 10 GiB). */
  @IsInt()
  @Min(1)
  @Max(MAX_VIDEO_SIZE_BYTES)
  size_bytes: number;

  /** File MIME type: `video/mp4` or `video/webm`. */
  @IsIn(ALLOWED_VIDEO_MIME_TYPES)
  mime_type: string;
}
