import { registerAs } from '@nestjs/config';

export default registerAs('storage', () => ({
  // Internal endpoint (Compose service name) used by the API/worker; the
  // public one is what the client reaches, so presigned URLs sign it instead.
  endpoint: process.env.S3_ENDPOINT!,
  publicEndpoint: process.env.S3_PUBLIC_ENDPOINT!,
  region: process.env.S3_REGION!,
  accessKey: process.env.S3_ACCESS_KEY!,
  secretKey: process.env.S3_SECRET_KEY!,
  bucket: process.env.S3_BUCKET!,
  urlTtlSeconds: parseInt(process.env.S3_URL_TTL_SECONDS || '3600', 10),
}));
