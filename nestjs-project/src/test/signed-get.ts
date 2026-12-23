import { request as httpRequest, type IncomingHttpHeaders } from 'http';

export interface SignedGetResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/**
 * GETs a URL signed for S3_PUBLIC_ENDPOINT from inside the container: the TCP
 * connection goes to S3_ENDPOINT while the Host header keeps the public host
 * the signature covers — the bytes a browser sends.
 */
export function getSignedUrl(
  signedUrl: string,
  headers: Record<string, string> = {},
): Promise<SignedGetResult> {
  const target = new URL(signedUrl);
  const internal = new URL(process.env.S3_ENDPOINT!);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: internal.hostname,
        port: internal.port,
        method: 'GET',
        path: `${target.pathname}${target.search}`,
        headers: { ...headers, Host: target.host },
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
    req.end();
  });
}
