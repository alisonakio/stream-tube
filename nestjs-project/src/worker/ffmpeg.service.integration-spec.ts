import { randomUUID } from 'node:crypto';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  generateVideoFixtures,
  type VideoFixtures,
} from '../test/video-fixtures';
import { FfmpegService } from './ffmpeg.service';
import { THUMBNAIL_WIDTH_PX } from './worker.constants';

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

describe('FfmpegService (integration)', () => {
  let module: TestingModule;
  let ffmpegService: FfmpegService;
  let storageService: StorageService;
  let fixtures: VideoFixtures;
  const storedObjects: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot(), StorageModule],
      providers: [FfmpegService],
    }).compile();
    ffmpegService = module.get(FfmpegService);
    storageService = module.get(StorageService);
    fixtures = await generateVideoFixtures();
  }, 60000);

  afterAll(async () => {
    for (const key of storedObjects.splice(0)) {
      await storageService.deleteObject(key);
    }
    await module.close();
  });

  /** Stores the bytes and returns an internal presigned GET for them. */
  async function storeAndSign(
    body: Buffer,
    contentType: string,
  ): Promise<string> {
    const key = `test-fixtures/${randomUUID()}`;
    await storageService.putObject(key, body, contentType);
    storedObjects.push(key);
    return storageService.presignGet(key, { public: false, expiresIn: 300 });
  }

  describe('probe', () => {
    it('reads container, codecs and dimensions of an MP4 H.264/AAC from a signed URL', async () => {
      const url = await storeAndSign(fixtures.mp4, 'video/mp4');

      const result = await ffmpegService.probe(url);

      expect(result.format.format_name).toContain('mp4');
      expect(Number(result.format.duration)).toBeCloseTo(2, 0);
      expect(result.format.size).toBe(String(fixtures.mp4.length));
      expect(result.streams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            codec_type: 'video',
            codec_name: 'h264',
            width: 320,
            height: 240,
          }),
          expect.objectContaining({ codec_type: 'audio', codec_name: 'aac' }),
        ]),
      );
    });

    it('reads a WebM VP9/Opus', async () => {
      const url = await storeAndSign(fixtures.webm, 'video/webm');

      const result = await ffmpegService.probe(url);

      expect(result.format.format_name).toContain('webm');
      expect(result.streams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ codec_type: 'video', codec_name: 'vp9' }),
          expect.objectContaining({ codec_type: 'audio', codec_name: 'opus' }),
        ]),
      );
    });

    it('reports the real content of an MKV/HEVC declared as video/mp4', async () => {
      const url = await storeAndSign(fixtures.mkv, 'video/mp4');

      const result = await ffmpegService.probe(url);

      expect(result.format.format_name).toContain('matroska');
      expect(result.streams).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ codec_type: 'video', codec_name: 'hevc' }),
        ]),
      );
    });

    it('does not follow the URLs listed by an uploaded playlist', async () => {
      const target = await storeAndSign(fixtures.mp4, 'video/mp4');
      const playlist = [
        '#EXTM3U',
        '#EXT-X-TARGETDURATION:2',
        '#EXTINF:2,',
        target,
        '#EXT-X-ENDLIST',
      ].join('\n');
      const url = await storeAndSign(Buffer.from(playlist), 'video/mp4');

      await expect(ffmpegService.probe(url)).rejects.toThrow(
        /not on whitelist/i,
      );
    });

    it('rejects when the object is not a readable video', async () => {
      const url = await storeAndSign(
        Buffer.from('definitely not a video'),
        'video/mp4',
      );

      await expect(ffmpegService.probe(url)).rejects.toThrow(/ffprobe/);
      await expect(ffmpegService.probe(url)).rejects.not.toThrow(/X-Amz/);
    });
  });

  describe('extractFrame', () => {
    it(`returns a JPEG ${THUMBNAIL_WIDTH_PX}px wide with the aspect ratio kept`, async () => {
      const url = await storeAndSign(fixtures.mp4, 'video/mp4');

      const frame = await ffmpegService.extractFrame(url, 0.2);

      expect(frame.subarray(0, 3).equals(JPEG_MAGIC)).toBe(true);
      const thumbnailUrl = await storeAndSign(frame, 'image/jpeg');
      const { streams } = await ffmpegService.probe(thumbnailUrl);
      expect(streams[0]).toMatchObject({
        width: THUMBNAIL_WIDTH_PX,
        height: 960, // 320x240 → 4:3
      });
    });

    it('rejects when the object cannot be decoded', async () => {
      const url = await storeAndSign(Buffer.from('garbage'), 'video/mp4');

      await expect(ffmpegService.extractFrame(url, 0)).rejects.toThrow(
        /ffmpeg/,
      );
    });
  });
});
