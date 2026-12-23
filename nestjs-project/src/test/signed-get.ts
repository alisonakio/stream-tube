import { requestSignedUrl, type SignedRequestResult } from './signed-request';

/** GETs a URL signed for S3_PUBLIC_ENDPOINT (see `requestSignedUrl`). */
export function getSignedUrl(
  signedUrl: string,
  headers: Record<string, string> = {},
): Promise<SignedRequestResult> {
  return requestSignedUrl('GET', signedUrl, { headers });
}
