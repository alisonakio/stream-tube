import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  Min,
} from 'class-validator';
import { MAX_PART_NUMBERS_PER_REQUEST } from '../videos.constants';

export class PartUrlsDto {
  /** Part numbers to sign (1-based, at most `part_count`). */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_PART_NUMBERS_PER_REQUEST)
  @IsInt({ each: true })
  @Min(1, { each: true })
  part_numbers: number[];
}

export class PartUrlDto {
  @ApiProperty({ example: 1 })
  part_number: number;

  @ApiProperty({
    description: 'Presigned URL: PUT the part bytes here and keep the ETag',
    example:
      'http://localhost:9000/streamtube/videos/aB3dE5gH7jK?partNumber=1&uploadId=...',
  })
  url: string;
}

export class PartUrlsResponseDto {
  @ApiProperty({ type: [PartUrlDto] })
  parts: PartUrlDto[];

  @ApiProperty({
    description: 'Seconds until the URLs expire',
    example: 3600,
  })
  expires_in: number;
}
