import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsString,
  Min,
  Validate,
  ValidateNested,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { VideoProcessingStatus } from '../entities/video.entity';
import { MAX_UPLOAD_PARTS } from '../videos.constants';

export class UploadedPartDto {
  /** Part number the ETag belongs to (1-based). */
  @IsInt()
  @Min(1)
  part_number: number;

  /** ETag the storage returned for the part's PUT. */
  @IsString()
  @IsNotEmpty()
  etag: string;
}

/** Part numbers must be strictly ascending, as the storage requires. */
@ValidatorConstraint({ name: 'ascendingPartNumbers' })
class AscendingPartNumbersConstraint implements ValidatorConstraintInterface {
  validate(parts: unknown): boolean {
    if (!Array.isArray(parts)) return true; // @IsArray reports this
    return parts.every(
      (part: Partial<UploadedPartDto> | undefined, i) =>
        i === 0 ||
        Number(part?.part_number) >
          Number((parts[i - 1] as Partial<UploadedPartDto>)?.part_number),
    );
  }

  defaultMessage(): string {
    return 'parts must be in strictly ascending part_number order';
  }
}

export class CompleteUploadDto {
  /** Every uploaded part with its ETag, in ascending `part_number` order. */
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_UPLOAD_PARTS)
  @ValidateNested({ each: true })
  @Type(() => UploadedPartDto)
  @Validate(AscendingPartNumbersConstraint)
  parts: UploadedPartDto[];
}

export class CompleteUploadResponseDto {
  @ApiProperty({ description: "The video's public id", example: 'aB3dE5gH7jK' })
  id: string;

  @ApiProperty({
    enum: [VideoProcessingStatus.PROCESSING],
    example: VideoProcessingStatus.PROCESSING,
  })
  processing_status: VideoProcessingStatus.PROCESSING;
}
