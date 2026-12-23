import {
  Video,
  VideoFailureReason,
  VideoProcessingStatus,
  VideoPublicationStatus,
} from '../entities/video.entity';
import { VideoResponseDto } from './video-response.dto';

const INTERNAL_KEYS = [
  'public_id',
  'channel_id',
  'channel',
  'storage_key',
  'multipart_upload_id',
  'thumbnail_key',
  'original_filename',
  'declared_size_bytes',
  'declared_mime_type',
];

function buildVideo(overrides: Partial<Video> = {}): Video {
  return Object.assign(new Video(), {
    id: '6f1c2c7e-3b0a-4a51-9a49-1f3f5d1b2c3d',
    public_id: 'aB3dE5gH7jK',
    channel_id: '0b6a1d2e-8f7c-4e5d-9a1b-2c3d4e5f6a7b',
    title: 'clip',
    description: null,
    original_filename: 'clip.mp4',
    declared_size_bytes: '1024',
    declared_mime_type: 'video/mp4',
    processing_status: VideoProcessingStatus.UPLOADING,
    publication_status: VideoPublicationStatus.DRAFT,
    storage_key: 'videos/aB3dE5gH7jK',
    multipart_upload_id: 'upload-123',
    thumbnail_key: null,
    duration_seconds: null,
    width: null,
    height: null,
    video_codec: null,
    audio_codec: null,
    container: null,
    bitrate: null,
    size_bytes: null,
    failure_reason: null,
    created_at: new Date('2026-12-22T10:00:00Z'),
    updated_at: new Date('2026-12-22T10:05:00Z'),
    ...overrides,
  });
}

describe('VideoResponseDto.fromEntity', () => {
  it('should expose public_id as id and never the internal uuid', () => {
    const video = buildVideo();

    const dto = VideoResponseDto.fromEntity(video);

    expect(dto.id).toBe('aB3dE5gH7jK');
    expect(Object.values(dto)).not.toContain(video.id);
  });

  it('should omit storage and upload internals', () => {
    const dto = VideoResponseDto.fromEntity(
      buildVideo({ thumbnail_key: 'thumbnails/x.jpg' }),
    );

    for (const key of INTERNAL_KEYS) {
      expect(dto).not.toHaveProperty(key);
    }
  });

  it('should keep metadata null before the video is ready', () => {
    const dto = VideoResponseDto.fromEntity(buildVideo());

    expect(dto).toMatchObject({
      processing_status: VideoProcessingStatus.UPLOADING,
      publication_status: VideoPublicationStatus.DRAFT,
      failure_reason: null,
      duration_seconds: null,
      width: null,
      height: null,
      video_codec: null,
      audio_codec: null,
      container: null,
      bitrate: null,
      size_bytes: null,
    });
  });

  it('should convert bigint/numeric strings from pg into numbers', () => {
    const dto = VideoResponseDto.fromEntity(
      buildVideo({
        processing_status: VideoProcessingStatus.READY,
        duration_seconds: '12.345',
        bitrate: '4500000',
        size_bytes: '10737418240',
      }),
    );

    expect(dto.duration_seconds).toBe(12.345);
    expect(dto.bitrate).toBe(4500000);
    expect(dto.size_bytes).toBe(10737418240);
  });

  it('should carry failure_reason of a failed video', () => {
    const dto = VideoResponseDto.fromEntity(
      buildVideo({
        processing_status: VideoProcessingStatus.FAILED,
        failure_reason: VideoFailureReason.PROBE_FAILED,
      }),
    );

    expect(dto.failure_reason).toBe(VideoFailureReason.PROBE_FAILED);
  });
});
