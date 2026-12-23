import { ListPartsCommand, S3Client } from '@aws-sdk/client-s3';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import { request as httpRequest } from 'http';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';
import { createRawS3Client } from '../test/raw-s3-client';

const MIB = 1024 * 1024;
const PART_1_SIZE = 5 * MIB; // S3/MinIO minimum for every part but the last
const PART_2_SIZE = 1234;

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/**
 * Sends a request to a URL signed for S3_PUBLIC_ENDPOINT from inside the
 * container. The public host (localhost:9000) is not reachable here, so the
 * TCP connection goes to S3_ENDPOINT while the Host header keeps the public
 * host the signature was computed for — the same bytes a browser would send.
 */
function sendSigned(
  signedUrl: string,
  method: 'GET' | 'PUT',
  options: { body?: Buffer; headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  const target = new URL(signedUrl);
  const internal = new URL(process.env.S3_ENDPOINT!);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: internal.hostname,
        port: internal.port,
        method,
        path: `${target.pathname}${target.search}`,
        headers: {
          ...options.headers,
          Host: target.host,
          ...(options.body
            ? { 'Content-Length': String(options.body.length) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}

describe('StorageService (integration)', () => {
  let module: TestingModule;
  let storage: StorageService;
  let rawClient: S3Client;
  const createdKeys: string[] = [];

  const newKey = (): string => {
    const key = `test/storage-service/${randomUUID()}`;
    createdKeys.push(key);
    return key;
  };

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot(), StorageModule],
    }).compile();
    storage = module.get(StorageService);

    const config = storageConfig();
    rawClient = createRawS3Client(config);
  });

  afterAll(async () => {
    await Promise.all(createdKeys.map((key) => storage.deleteObject(key)));
    rawClient.destroy();
    await module.close();
  });

  describe('multipart upload via presigned part URLs', () => {
    it('should assemble 2 parts uploaded through signed URLs into one object with the summed size', async () => {
      const key = newKey();
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');

      const parts = [
        Buffer.alloc(PART_1_SIZE, 1),
        Buffer.alloc(PART_2_SIZE, 2),
      ];
      const completed: { partNumber: number; etag: string }[] = [];
      for (const [index, body] of parts.entries()) {
        const partNumber = index + 1;
        const url = await storage.presignUploadPart(
          key,
          uploadId,
          partNumber,
          body.length,
          300,
        );
        const res = await sendSigned(url, 'PUT', { body });
        expect(res.status).toBe(200);
        completed.push({ partNumber, etag: res.headers.etag as string });
      }

      await storage.completeMultipartUpload(key, uploadId, completed);

      await expect(storage.headObject(key)).resolves.toEqual({
        contentLength: PART_1_SIZE + PART_2_SIZE,
        contentType: 'video/mp4',
      });
    });

    it('should sign part URLs for the public endpoint host', async () => {
      const key = newKey();
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');

      const url = await storage.presignUploadPart(
        key,
        uploadId,
        1,
        PART_2_SIZE,
        300,
      );
      await storage.abortMultipartUpload(key, uploadId);

      expect(new URL(url).host).toBe(
        new URL(process.env.S3_PUBLIC_ENDPOINT!).host,
      );
      expect(new URL(url).host).not.toBe(
        new URL(process.env.S3_ENDPOINT!).host,
      );
      // No default CRC32 leaking into the signed URL (TD-04 / WHEN_REQUIRED).
      expect(url).not.toMatch(/x-amz-checksum/i);
      expect(url).not.toMatch(/x-amz-sdk-checksum-algorithm/i);
    });

    it('should accept only a PUT of the signed size', async () => {
      const key = newKey();
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
      const url = await storage.presignUploadPart(
        key,
        uploadId,
        1,
        PART_2_SIZE,
        300,
      );
      const put = (size: number) =>
        sendSigned(url, 'PUT', { body: Buffer.alloc(size, 4) });

      expect(new URL(url).searchParams.get('X-Amz-SignedHeaders')).toContain(
        'content-length',
      );
      expect((await put(PART_2_SIZE + 1)).status).toBe(403);
      expect((await put(PART_2_SIZE - 1)).status).toBe(403);
      const accepted = await put(PART_2_SIZE);
      expect(accepted.status).toBe(200);
      expect(accepted.headers.etag).toBeTruthy();

      await storage.abortMultipartUpload(key, uploadId);
    });

    it('should drop pending parts when the multipart upload is aborted', async () => {
      const key = newKey();
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
      const url = await storage.presignUploadPart(
        key,
        uploadId,
        1,
        PART_2_SIZE,
        300,
      );
      const res = await sendSigned(url, 'PUT', {
        body: Buffer.alloc(PART_2_SIZE, 3),
      });
      expect(res.status).toBe(200);

      await storage.abortMultipartUpload(key, uploadId);

      await expect(
        rawClient.send(
          new ListPartsCommand({
            Bucket: process.env.S3_BUCKET!,
            Key: key,
            UploadId: uploadId,
          }),
        ),
      ).rejects.toMatchObject({ name: 'NoSuchUpload' });
      await expect(storage.headObject(key)).resolves.toBeNull();
    });
  });

  describe('presignGet', () => {
    const content = Buffer.from('0123456789abcdefghij');
    let key: string;

    beforeAll(async () => {
      key = newKey();
      await storage.putObject(key, content, 'video/mp4');
    });

    it('should return Content-Disposition attachment when contentDisposition is given', async () => {
      const url = await storage.presignGet(key, {
        public: true,
        contentDisposition: 'attachment; filename="my-video.mp4"',
        expiresIn: 60,
      });

      const res = await sendSigned(url, 'GET');

      expect(new URL(url).host).toBe(
        new URL(process.env.S3_PUBLIC_ENDPOINT!).host,
      );
      expect(res.status).toBe(200);
      expect(res.headers['content-disposition']).toBe(
        'attachment; filename="my-video.mp4"',
      );
      expect(res.body.equals(content)).toBe(true);
    });

    it('should answer 206 Partial Content for a Range request', async () => {
      const url = await storage.presignGet(key, {
        public: true,
        expiresIn: 60,
      });

      const res = await sendSigned(url, 'GET', {
        headers: { Range: 'bytes=5-9' },
      });

      expect(res.status).toBe(206);
      expect(res.headers['content-range']).toBe(`bytes 5-9/${content.length}`);
      expect(res.body.toString()).toBe('56789');
    });

    it('should sign for the internal endpoint when public is false', async () => {
      const url = await storage.presignGet(key, {
        public: false,
        expiresIn: 60,
      });

      const res = await fetch(url);

      expect(new URL(url).host).toBe(new URL(process.env.S3_ENDPOINT!).host);
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).equals(content)).toBe(true);
    });
  });

  describe('headObject / deleteObject', () => {
    it('should return null for a missing object and after deletion', async () => {
      const key = newKey();
      await expect(storage.headObject(key)).resolves.toBeNull();

      await storage.putObject(key, Buffer.from('x'), 'image/jpeg');
      await expect(storage.headObject(key)).resolves.toEqual({
        contentLength: 1,
        contentType: 'image/jpeg',
      });

      await storage.deleteObject(key);
      await expect(storage.headObject(key)).resolves.toBeNull();
    });
  });
});
