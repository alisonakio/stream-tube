import { randomInt } from 'crypto';

const BASE62_ALPHABET =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const PUBLIC_ID_LENGTH = 11;

// randomInt draws uniformly from the alphabet (no modulo bias) using a CSPRNG
export function generatePublicId(): string {
  let id = '';
  for (let i = 0; i < PUBLIC_ID_LENGTH; i++) {
    id += BASE62_ALPHABET[randomInt(BASE62_ALPHABET.length)];
  }
  return id;
}
