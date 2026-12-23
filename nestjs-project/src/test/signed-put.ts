import { request as httpRequest } from 'http';

export interface SignedPutResult {
  status: number;
  etag: string | undefined;
}

/**
 * PUTs bytes to a URL signed for S3_PUBLIC_ENDPOINT from inside the
 * container: the TCP connection goes to S3_ENDPOINT while the Host header
 * keeps the public host the signature covers — the bytes a browser sends.
 */
export function putSignedUrl(
  signedUrl: string,
  body: Buffer,
): Promise<SignedPutResult> {
  const target = new URL(signedUrl);
  const internal = new URL(process.env.S3_ENDPOINT!);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: internal.hostname,
        port: internal.port,
        method: 'PUT',
        path: `${target.pathname}${target.search}`,
        headers: { Host: target.host, 'Content-Length': String(body.length) },
      },
      (res) => {
        res.resume();
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, etag: res.headers.etag }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
