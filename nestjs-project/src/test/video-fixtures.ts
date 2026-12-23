import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface VideoFixtures {
  /** MP4, H.264 + AAC, 320x240, 2 s. */
  mp4: Buffer;
  /** WebM, VP9 + Opus, 320x240, 2 s. */
  webm: Buffer;
  /** Matroska, HEVC + AAC, 320x240, 2 s — outside the allowlist. */
  mkv: Buffer;
}

const DURATION_SECONDS = '2';
const SOURCES = [
  '-f',
  'lavfi',
  '-i',
  `testsrc=size=320x240:rate=25:duration=${DURATION_SECONDS}`,
  '-f',
  'lavfi',
  '-i',
  `sine=frequency=440:duration=${DURATION_SECONDS}`,
];

async function encode(
  dir: string,
  file: string,
  codecArgs: string[],
): Promise<Buffer> {
  const path = join(dir, file);
  await execFileAsync('ffmpeg', [
    '-y',
    '-v',
    'error',
    ...SOURCES,
    ...codecArgs,
    '-shortest',
    path,
  ]);
  return readFile(path);
}

/** Small synthetic videos encoded on the fly, so no binaries live in git. */
export async function generateVideoFixtures(): Promise<VideoFixtures> {
  const dir = await mkdtemp(join(tmpdir(), 'video-fixtures-'));
  try {
    const [mp4, webm, mkv] = await Promise.all([
      encode(dir, 'sample.mp4', [
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-movflags',
        '+faststart',
      ]),
      encode(dir, 'sample.webm', [
        '-c:v',
        'libvpx-vp9',
        '-deadline',
        'realtime',
        '-b:v',
        '200k',
        '-c:a',
        'libopus',
      ]),
      encode(dir, 'sample.mkv', [
        '-c:v',
        'libx265',
        '-preset',
        'ultrafast',
        '-x265-params',
        'log-level=error',
        '-c:a',
        'aac',
      ]),
    ]);
    return { mp4, webm, mkv };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
