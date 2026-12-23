import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import {
  CompleteUploadDto,
  CompleteUploadResponseDto,
} from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { InitiateUploadResponseDto } from './dto/initiate-upload-response.dto';
import { PartUrlsDto, PartUrlsResponseDto } from './dto/part-urls.dto';
import { PlaybackUrlResponseDto } from './dto/playback-url-response.dto';
import { VideoResponseDto } from './dto/video-response.dto';
import { VideosService } from './videos.service';

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Start a video upload',
    description:
      "Pre-registers the video as a draft in the caller's channel and opens a multipart upload in the storage. The file bytes go straight to the storage through the part URLs from POST /videos/:id/upload/part-urls.",
  })
  @ApiBody({ type: CreateVideoDto })
  @ApiResponse({
    status: 201,
    description: 'Draft created and multipart upload opened',
    type: InitiateUploadResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed: missing or invalid fields, MIME type outside the allowlist, or size above 10 GiB',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async create(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateVideoDto,
  ): Promise<InitiateUploadResponseDto> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Get(':id')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get a video',
    description:
      "Returns the video's lifecycle status (uploading, processing, ready or failed) and the metadata extracted by processing. Metadata fields are null until the video is ready.",
  })
  @ApiParam({
    name: 'id',
    description: "The video's public id",
    example: 'aB3dE5gH7jK',
  })
  @ApiResponse({
    status: 200,
    description: 'Video status and metadata',
    type: VideoResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND: unknown id or the caller is not the owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async findOne(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<VideoResponseDto> {
    const video = await this.videosService.findOwnedOrFail(user.sub, id);
    return VideoResponseDto.fromEntity(video);
  }

  @Get(':id/stream-url')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get a streaming URL',
    description:
      "Returns a short-lived presigned GET on the video's original file. The storage answers HTTP Range requests (206 Partial Content), so players can seek without the bytes going through the API.",
  })
  @ApiParam({
    name: 'id',
    description: "The video's public id",
    example: 'aB3dE5gH7jK',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned streaming URL',
    type: PlaybackUrlResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND: unknown id or the caller is not the owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_READY: the video has not finished processing',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getStreamUrl(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<PlaybackUrlResponseDto> {
    return this.videosService.getStreamUrl(user.sub, id);
  }

  @Get(':id/download-url')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get a download URL',
    description:
      'Returns a short-lived presigned GET that downloads the original file as an attachment under its upload name (Content-Disposition with an ASCII filename and a UTF-8 filename*).',
  })
  @ApiParam({
    name: 'id',
    description: "The video's public id",
    example: 'aB3dE5gH7jK',
  })
  @ApiResponse({
    status: 200,
    description: 'Presigned download URL',
    type: PlaybackUrlResponseDto,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND: unknown id or the caller is not the owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_READY: the video has not finished processing',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async getDownloadUrl(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<PlaybackUrlResponseDto> {
    return this.videosService.getDownloadUrl(user.sub, id);
  }

  @Post(':id/upload/part-urls')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Sign upload part URLs',
    description:
      'Returns one presigned URL per requested part. The client PUTs each part straight to the storage and keeps the returned ETag for POST /videos/:id/upload/complete. Each URL is signed for the exact size of its part: part_size_bytes for every part but the last, which takes the remaining bytes. The storage answers 403 to a PUT of any other size.',
  })
  @ApiParam({
    name: 'id',
    description: "The video's public id",
    example: 'aB3dE5gH7jK',
  })
  @ApiBody({ type: PartUrlsDto })
  @ApiResponse({
    status: 200,
    description: 'Presigned part URLs',
    type: PartUrlsResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed: part_numbers missing, empty, above 100 entries, below 1 or above part_count',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND: unknown id or the caller is not the owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'INVALID_UPLOAD_STATE: the video is no longer uploading',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async signPartUrls(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: PartUrlsDto,
  ): Promise<PartUrlsResponseDto> {
    return this.videosService.signUploadParts(user.sub, id, dto.part_numbers);
  }

  @Post(':id/upload/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Complete a video upload',
    description:
      'Closes the multipart upload with the parts and ETags the client collected, checks the final size and queues the video for processing. A repeat while the video is processing answers 202 again without queuing a second job.',
  })
  @ApiParam({
    name: 'id',
    description: "The video's public id",
    example: 'aB3dE5gH7jK',
  })
  @ApiBody({ type: CompleteUploadDto })
  @ApiResponse({
    status: 202,
    description: 'Upload closed and processing queued',
    type: CompleteUploadResponseDto,
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed (parts missing, empty, above 10000 entries or out of order), INVALID_UPLOAD_PARTS (the storage rejected a part, an ETag or the part order) or UPLOAD_SIZE_MISMATCH (the final object size differs from the declared one)',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND: unknown id or the caller is not the owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'INVALID_UPLOAD_STATE: the video is already ready or failed',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<CompleteUploadResponseDto> {
    return this.videosService.completeUpload(
      user.sub,
      id,
      dto.parts.map((part) => ({
        partNumber: part.part_number,
        etag: part.etag,
      })),
    );
  }

  @Delete(':id/upload')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Abort a video upload',
    description:
      'Aborts the multipart upload in the storage, freeing the uploaded parts, and deletes the draft video. Only allowed while the video is uploading.',
  })
  @ApiParam({
    name: 'id',
    description: "The video's public id",
    example: 'aB3dE5gH7jK',
  })
  @ApiResponse({
    status: 204,
    description: 'Upload aborted and draft deleted',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 404,
    description: 'VIDEO_NOT_FOUND: unknown id or the caller is not the owner',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  @ApiResponse({
    status: 409,
    description: 'INVALID_UPLOAD_STATE: the video is no longer uploading',
    schema: { $ref: getSchemaPath(ApiErrorEnvelope) },
  })
  async abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<void> {
    await this.videosService.abortUpload(user.sub, id);
  }
}
