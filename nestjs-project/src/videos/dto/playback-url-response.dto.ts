import { ApiProperty } from '@nestjs/swagger';

/** Short-lived presigned GET on the storage, for streaming or download. */
export class PlaybackUrlResponseDto {
  @ApiProperty({
    description:
      'Presigned GET on the storage. The bytes go straight from the storage to the client.',
    example:
      'http://localhost:9000/streamtube/videos/aB3dE5gH7jK?X-Amz-Algorithm=AWS4-HMAC-SHA256&...',
  })
  url: string;

  @ApiProperty({
    description: 'When the storage stops accepting the URL (ISO-8601)',
    example: '2026-12-22T22:00:00.000Z',
  })
  expires_at: string;
}
