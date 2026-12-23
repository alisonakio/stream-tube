import { randomInt } from 'crypto';
import { PUBLIC_ID_ALPHABET, PUBLIC_ID_LENGTH } from './videos.constants';

// randomInt draws uniformly from the alphabet (no modulo bias) using a CSPRNG
export function generatePublicId(): string {
  let id = '';
  for (let i = 0; i < PUBLIC_ID_LENGTH; i++) {
    id += PUBLIC_ID_ALPHABET[randomInt(PUBLIC_ID_ALPHABET.length)];
  }
  return id;
}
