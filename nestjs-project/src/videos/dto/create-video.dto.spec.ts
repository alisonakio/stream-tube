import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateVideoDto } from './create-video.dto';

async function invalidProperties(filename: unknown): Promise<string[]> {
  const dto = plainToInstance(CreateVideoDto, {
    filename,
    size_bytes: 1024,
    mime_type: 'video/mp4',
  });
  const errors = await validate(dto);
  return errors.map((error) => error.property);
}

describe('CreateVideoDto filename', () => {
  it('should accept accents and emoji', async () => {
    await expect(invalidProperties('Minhas férias 🏖️.mp4')).resolves.toEqual(
      [],
    );
  });

  it.each([
    ['NUL', 'a\u0000.mp4'],
    ['line feed', 'a\n.mp4'],
    ['tab', 'a\t.mp4'],
    ['DEL', 'a\u007f.mp4'],
    ['C1 control', 'a\u0085.mp4'],
  ])('should reject the control character %s', async (_name, filename) => {
    await expect(invalidProperties(filename)).resolves.toEqual(['filename']);
  });

  it.each([
    ['letters', 'a'.repeat(255)],
    ['astral emoji', '🎬'.repeat(255)],
    ['variation selectors', 'a'.repeat(155) + '\ufe0f'.repeat(100)],
  ])('should accept 255 code points of %s', async (_name, filename) => {
    await expect(invalidProperties(filename)).resolves.toEqual([]);
  });

  it.each([
    ['letters', 'a'.repeat(256)],
    ['astral emoji', '🎬'.repeat(256)],
    ['variation selectors', 'a'.repeat(200) + '\ufe0f'.repeat(200)],
  ])(
    'should reject more than 255 code points of %s',
    async (_name, filename) => {
      await expect(invalidProperties(filename)).resolves.toEqual(['filename']);
    },
  );

  it.each([
    ['an empty string', ''],
    ['a number', 42],
    ['a missing value', undefined],
  ])('should reject %s', async (_name, filename) => {
    await expect(invalidProperties(filename)).resolves.toEqual(['filename']);
  });
});
