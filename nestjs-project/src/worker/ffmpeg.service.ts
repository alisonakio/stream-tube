import { spawn } from 'node:child_process';
import { Injectable } from '@nestjs/common';
import {
  FFMPEG_TIMEOUT_MS,
  FFPROBE_TIMEOUT_MS,
  INPUT_FORMAT_WHITELIST,
  THUMBNAIL_WIDTH_PX,
} from './worker.constants';

export interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
}

export interface ProbeFormat {
  format_name?: string;
  duration?: string;
  size?: string;
  bit_rate?: string;
  tags?: Record<string, string>;
}

/** Subset of `ffprobe -print_format json -show_format -show_streams`. */
export interface ProbeResult {
  format: ProbeFormat;
  streams: ProbeStream[];
}

interface RunResult {
  stdout: Buffer;
  stderr: string;
}

/**
 * Thin wrapper over the ffprobe/ffmpeg binaries. Both read straight from a
 * presigned URL, so the storage serves only the byte ranges they ask for
 * instead of a full copy of the upload.
 */
@Injectable()
export class FfmpegService {
  async probe(url: string): Promise<ProbeResult> {
    const { stdout } = await this.run(
      'ffprobe',
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        '-format_whitelist',
        INPUT_FORMAT_WHITELIST,
        url,
      ],
      FFPROBE_TIMEOUT_MS,
    );
    const parsed = JSON.parse(stdout.toString('utf8')) as Partial<ProbeResult>;
    return { format: parsed.format ?? {}, streams: parsed.streams ?? [] };
  }

  /** One JPEG frame, `THUMBNAIL_WIDTH_PX` wide with the aspect ratio kept. */
  async extractFrame(url: string, atSeconds: number): Promise<Buffer> {
    const { stdout } = await this.run(
      'ffmpeg',
      [
        '-v',
        'error',
        // -ss before -i seeks in the input, so only the needed ranges are read
        '-ss',
        atSeconds.toFixed(3),
        '-format_whitelist',
        INPUT_FORMAT_WHITELIST,
        '-i',
        url,
        '-frames:v',
        '1',
        // -2 keeps the aspect ratio with an even height (required by mjpeg)
        '-vf',
        `scale=${THUMBNAIL_WIDTH_PX}:-2`,
        '-f',
        'image2',
        '-c:v',
        'mjpeg',
        'pipe:1',
      ],
      FFMPEG_TIMEOUT_MS,
    );
    if (stdout.length === 0) {
      throw new Error(`ffmpeg produced no frame at ${atSeconds}s`);
    }
    return stdout;
  }

  private run(
    command: string,
    args: string[],
    timeoutMs: number,
  ): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.on('error', reject);
      child.on('close', (code, signal) => {
        // ffmpeg echoes its input: keep the URL signature out of errors and logs
        const errorOutput = Buffer.concat(stderr)
          .toString('utf8')
          .replace(/\?X-Amz-[^\s:]+/g, '?<signed>')
          .trim();
        if (code === 0) {
          resolve({ stdout: Buffer.concat(stdout), stderr: errorOutput });
          return;
        }
        reject(
          new Error(
            `${command} exited with ${signal ?? `code ${code}`}: ${errorOutput}`,
          ),
        );
      });
    });
  }
}
