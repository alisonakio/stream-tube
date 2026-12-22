import { generatePublicId } from './public-id.util';

describe('generatePublicId', () => {
  it('should always return 11 base62 characters', () => {
    for (let i = 0; i < 1000; i++) {
      expect(generatePublicId()).toMatch(/^[0-9A-Za-z]{11}$/);
    }
  });

  it('should produce distinct ids across calls', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => generatePublicId()));

    expect(ids.size).toBe(1000);
  });
});
