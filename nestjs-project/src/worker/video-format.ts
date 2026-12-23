import type { ALLOWED_VIDEO_MIME_TYPES } from '../videos/videos.constants';
import type { ProbeResult, ProbeStream } from './ffmpeg.service';

export type AcceptedContainer = 'mp4' | 'webm';

/**
 * MIME type an upload must declare for each container. The object keeps the
 * declared Content-Type (it is never rewritten), so a mismatch would be served
 * with the wrong type.
 */
const CONTAINER_MIME_TYPES: Record<
  AcceptedContainer,
  (typeof ALLOWED_VIDEO_MIME_TYPES)[number]
> = {
  mp4: 'video/mp4',
  webm: 'video/webm',
};

/** Whether the detected container is the one the upload declared. */
export function matchesDeclaredMimeType(
  container: AcceptedContainer,
  declaredMimeType: string,
): boolean {
  return CONTAINER_MIME_TYPES[container] === declaredMimeType;
}

export interface AcceptedFormat {
  container: AcceptedContainer;
  videoStream: ProbeStream;
  videoCodec: string;
  /** `null` for videos without an audio track. */
  audioCodec: string | null;
}

/**
 * Codecs each container may carry. Files are served as uploaded (no remux),
 * so only combinations browsers play natively are accepted.
 */
const ALLOWED_CODECS: Record<
  AcceptedContainer,
  { video: readonly string[]; audio: readonly string[] }
> = {
  mp4: { video: ['h264'], audio: ['aac'] },
  webm: { video: ['vp8', 'vp9'], audio: ['opus', 'vorbis'] },
};

/** QuickTime brand: shares ffprobe's `mov,mp4,…` demuxer but is not MP4. */
const QUICKTIME_BRAND = 'qt';

/**
 * ffprobe reports one demuxer for a family of formats (`mov,mp4,m4a,…`,
 * `matroska,webm`), so the container is told apart by the brand (MP4) and
 * by the codecs (a Matroska file with WebM codecs is a valid WebM).
 */
function detectContainer(probe: ProbeResult): AcceptedContainer | null {
  const demuxers = (probe.format.format_name ?? '').split(',');
  if (demuxers.includes('mp4')) {
    const brand = (probe.format.tags?.major_brand ?? '').trim();
    return brand === QUICKTIME_BRAND ? null : 'mp4';
  }
  if (demuxers.includes('webm')) {
    return 'webm';
  }
  return null;
}

/** Returns the accepted format, or `null` when the file is outside the allowlist. */
export function matchAllowedFormat(probe: ProbeResult): AcceptedFormat | null {
  const container = detectContainer(probe);
  if (!container) {
    return null;
  }
  const allowed = ALLOWED_CODECS[container];

  const videoStream = probe.streams.find((s) => s.codec_type === 'video');
  if (
    !videoStream?.codec_name ||
    !allowed.video.includes(videoStream.codec_name)
  ) {
    return null;
  }

  const audioStream = probe.streams.find((s) => s.codec_type === 'audio');
  if (
    audioStream &&
    (!audioStream.codec_name || !allowed.audio.includes(audioStream.codec_name))
  ) {
    return null;
  }

  return {
    container,
    videoStream,
    videoCodec: videoStream.codec_name,
    audioCodec: audioStream?.codec_name ?? null,
  };
}
