---
libs:
  "bullmq":
    version: "^6.9.0"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-12-22T21:23:45Z"
  "@nestjs/bullmq":
    version: "^11.0.5"
    context7_id: "/nestjs/docs.nestjs.com"
    fetched_at: "2026-12-22T21:23:45Z"
  "@aws-sdk/client-s3":
    version: "^3.1196.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-22T21:23:45Z"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1196.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-22T21:23:45Z"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-23T12:43:04Z"
---

# Library References

Versions are the latest on npm at fetch time; none of these packages is installed in `nestjs-project/` yet. Pin them when adding the dependency.

### bullmq

Used by: phase-03-videos/TD-01 (queue), TD-11 (retries, unrecoverable failures).

- **Connection:** `Queue` and `Worker` both take `{ connection: { host, port } }` (Redis options). Each instance opens its own connection; default is `localhost:6379`, so always pass `REDIS_HOST`/`REDIS_PORT` (Docker service name, per TD-04).
- **Retries:** without `attempts` a failed job is not retried (default `attempts: 1`); without `backoff` retries are immediate.
  ```ts
  await queue.add('process-video', data, {
    attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
  });
  ```
- **Stop retrying:** throw `UnrecoverableError` (from `bullmq`) inside the processor; the job goes straight to the failed set, ignoring `attempts`.
  ```ts
  import { UnrecoverableError } from 'bullmq';
  throw new UnrecoverableError('Unsupported codec');
  ```
- **Dedup:** `jobId` overrides the generated id; adding a job with an existing `jobId` is a no-op. Useful to enqueue one processing job per video (`jobId: videoId`).
- **Cleanup:** `removeOnComplete: boolean | number | { age, count }` (eviction is best-effort, evaluated when another job finishes). Same shape for `removeOnFail`.

### @nestjs/bullmq

Used by: phase-03-videos/TD-01, TD-05 (worker as separate entrypoint).

Pinned to `^11`: 12.x is ESM-only and the project's Jest runs CommonJS. 11.0.5 peer deps: `bullmq ^3 || ^4 || ^5 || ^6`, `@nestjs/common` / `@nestjs/core ^10 || ^11`.

- **Root connection:** `BullModule.forRoot({ connection: { host, port } })` (or `forRootAsync` with `ConfigService`) in the app module.
- **Register queue:** `BullModule.registerQueue({ name: 'video-processing' })`; the name is the injection token.
- **Producer (API):**
  ```ts
  import { InjectQueue } from '@nestjs/bullmq';
  import { Queue } from 'bullmq';

  constructor(@InjectQueue('video-processing') private readonly queue: Queue) {}
  ```
- **Consumer (worker entrypoint):** class decorated with `@Processor(name)` extending `WorkerHost`, implementing `process(job)`; its return value is stored on the job. Register the processor only in the worker module so the API does not consume jobs.
  ```ts
  import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
  import { Job } from 'bullmq';

  @Processor('video-processing')
  export class VideoProcessor extends WorkerHost {
    async process(job: Job<{ videoId: string }>): Promise<void> { /* ... */ }

    @OnWorkerEvent('failed')
    onFailed(job: Job, err: Error) { /* mark video as failed after last attempt */ }
  }
  ```
- `job.updateProgress(n)` reports progress.

### @aws-sdk/client-s3

Used by: phase-03-videos/TD-02 (multipart), TD-03 (client), TD-04 (endpoints), TD-08 (GET URLs).

- **Client for MinIO/S3:** custom `endpoint` + `forcePathStyle: true` (bucket in the path, required by MinIO) + `region` + `credentials: { accessKeyId, secretAccessKey }`. Per TD-04, build two clients: one on `S3_ENDPOINT` (internal, Docker service name) for server-side calls, and one on `S3_PUBLIC_ENDPOINT` used only for presigning browser-facing URLs (the signature binds the host).
  ```ts
  new S3Client({
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: true,
    region: process.env.S3_REGION,
    credentials: { accessKeyId, secretAccessKey },
  });
  ```
- **Multipart (TD-02):** `CreateMultipartUploadCommand({ Bucket, Key, ContentType })` → `UploadId`; `UploadPartCommand({ Bucket, Key, UploadId, PartNumber })` per part (presigned, see below); `CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts: [{ PartNumber, ETag }] } })`; `AbortMultipartUploadCommand({ Bucket, Key, UploadId })` frees uploaded parts. Part numbers start at 1; S3 limits: 5 MiB min part (except last), 10,000 parts max.
- **Default checksums:** since 3.729.0 the SDK adds a CRC32 by default, which ends up in presigned `UploadPart` URLs and makes the real `PUT` fail. Set `requestChecksumCalculation: 'WHEN_REQUIRED'` on the client (confirm with the SI-03.2 integration test).

### @aws-sdk/s3-request-presigner

Used by: phase-03-videos/TD-02 (part URLs), TD-08 (stream/download URLs).

- `getSignedUrl(client, command, { expiresIn })` — `expiresIn` in seconds, default `900`. Works with any command (`GetObjectCommand`, `PutObjectCommand`, `UploadPartCommand`).
  ```ts
  import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
  import { GetObjectCommand, UploadPartCommand } from '@aws-sdk/client-s3';

  const partUrl = await getSignedUrl(publicClient,
    new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), { expiresIn: 3600 });

  const downloadUrl = await getSignedUrl(publicClient,
    new GetObjectCommand({ Bucket, Key, ResponseContentDisposition: 'attachment; filename="video.mp4"' }),
    { expiresIn: 300 });
  ```
- Sign with the client configured on the **public** endpoint; a URL signed for the internal host fails signature checks when the browser calls the public host.
