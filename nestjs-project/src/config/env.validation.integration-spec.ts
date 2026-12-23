import { envValidationSchema } from './env.validation';

const requiredEnv = {
  DB_USERNAME: 'user',
  DB_PASSWORD: 'pass',
  DB_NAME: 'db',
  JWT_SECRET: 'secret',
  JWT_REFRESH_SECRET: 'refresh-secret',
  S3_ENDPOINT: 'http://minio:9000',
  S3_PUBLIC_ENDPOINT: 'http://localhost:9000',
  S3_REGION: 'us-east-1',
  S3_ACCESS_KEY: 'access',
  S3_SECRET_KEY: 'secret',
  S3_BUCKET: 'bucket',
  REDIS_HOST: 'redis',
  REDIS_PORT: '6379',
};

const validate = (env: Record<string, string | undefined>) =>
  envValidationSchema.validate(
    { ...requiredEnv, ...env },
    { allowUnknown: true, abortEarly: false },
  );

describe('envValidationSchema — SWAGGER_ENABLED', () => {
  it('should reject SWAGGER_ENABLED with an invalid value', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'invalid' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('SWAGGER_ENABLED');
  });

  it('should accept SWAGGER_ENABLED=true', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'true' });
    expect(error).toBeUndefined();
  });

  it('should accept SWAGGER_ENABLED=false', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'false' });
    expect(error).toBeUndefined();
  });

  it('should apply default false when SWAGGER_ENABLED is not set', () => {
    const result = validate({});
    const value = result.value as { SWAGGER_ENABLED: string };
    const { error } = result;
    expect(error).toBeUndefined();
    expect(value.SWAGGER_ENABLED).toBe('false');
  });
});

describe('envValidationSchema — storage and queue keys', () => {
  it('should accept the complete storage and queue key set', () => {
    const { error } = validate({});
    expect(error).toBeUndefined();
  });

  it.each([
    'S3_ENDPOINT',
    'S3_PUBLIC_ENDPOINT',
    'S3_REGION',
    'S3_ACCESS_KEY',
    'S3_SECRET_KEY',
    'S3_BUCKET',
    'REDIS_HOST',
    'REDIS_PORT',
  ])('should reject boot without %s, naming the key', (key) => {
    const { error } = validate({ [key]: undefined });
    expect(error).toBeDefined();
    expect(error!.message).toContain(key);
  });

  it('should apply defaults for S3_URL_TTL_SECONDS and QUEUE_PREFIX', () => {
    const { value } = validate({}) as {
      value: { S3_URL_TTL_SECONDS: number; QUEUE_PREFIX: string };
    };
    expect(value.S3_URL_TTL_SECONDS).toBe(3600);
    expect(value.QUEUE_PREFIX).toBe('bull');
  });

  it('should accept S3_URL_TTL_SECONDS up to 7 days', () => {
    const { error } = validate({ S3_URL_TTL_SECONDS: '604800' });
    expect(error).toBeUndefined();
  });

  it.each(['604801', '1209600', '0', '-1', '1.5'])(
    'should reject S3_URL_TTL_SECONDS=%s',
    (ttl) => {
      const { error } = validate({ S3_URL_TTL_SECONDS: ttl });
      expect(error).toBeDefined();
      expect(error!.message).toContain('S3_URL_TTL_SECONDS');
    },
  );
});

describe('envValidationSchema — stuck-state sweep windows', () => {
  it('should default the upload window to 24h and the processing window to 60 min', () => {
    const { value } = validate({}) as {
      value: {
        VIDEO_UPLOAD_WINDOW_HOURS: number;
        VIDEO_PROCESSING_WINDOW_MINUTES: number;
      };
    };
    expect(value.VIDEO_UPLOAD_WINDOW_HOURS).toBe(24);
    expect(value.VIDEO_PROCESSING_WINDOW_MINUTES).toBe(60);
  });

  it.each([
    ['VIDEO_UPLOAD_WINDOW_HOURS', '23'],
    ['VIDEO_PROCESSING_WINDOW_MINUTES', '14'],
  ])('should reject %s below its minimum', (key, value) => {
    const { error } = validate({ [key]: value });
    expect(error).toBeDefined();
    expect(error!.message).toContain(key);
  });
});
