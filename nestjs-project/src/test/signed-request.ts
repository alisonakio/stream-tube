import { request as httpRequest, type IncomingHttpHeaders } from 'http';

export interface SignedRequestResult {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/**
 * Sends a request to a URL signed for S3_PUBLIC_ENDPOINT from inside the
 * container: the TCP connection goes to S3_ENDPOINT while the Host header
 * keeps the public host the signature covers — the bytes a browser sends.
 */
export function requestSignedUrl(
  method: 'GET' | 'PUT',
  signedUrl: string,
  {
    headers = {},
    body,
  }: { headers?: Record<string, string>; body?: Buffer } = {},
): Promise<SignedRequestResult> {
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
          ...headers,
          ...(body ? { 'Content-Length': String(body.length) } : {}),
          Host: target.host,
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
    req.end(body);
  });
}
