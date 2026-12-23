import { requestSignedUrl } from './signed-request';

export interface SignedPutResult {
  status: number;
  etag: string | undefined;
}

/** PUTs bytes to a URL signed for S3_PUBLIC_ENDPOINT (see `requestSignedUrl`). */
export async function putSignedUrl(
  signedUrl: string,
  body: Buffer,
): Promise<SignedPutResult> {
  const { status, headers } = await requestSignedUrl('PUT', signedUrl, {
    body,
  });
  return { status, etag: headers.etag };
}
