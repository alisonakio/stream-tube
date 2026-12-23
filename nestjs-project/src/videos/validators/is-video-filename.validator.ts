import { registerDecorator, ValidationOptions } from 'class-validator';

const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * Accepts a string of 1..maxCodePoints code points without control characters.
 * Code points are what Postgres counts in a `varchar(n)`; `@Length` does not
 * count variation selectors such as U+FE0F.
 */
export function IsVideoFilename(
  maxCodePoints: number,
  options?: ValidationOptions,
): PropertyDecorator {
  return (target, propertyName) => {
    registerDecorator({
      name: 'isVideoFilename',
      target: target.constructor,
      propertyName: propertyName as string,
      options,
      validator: {
        validate(value: unknown): boolean {
          if (typeof value !== 'string' || CONTROL_CHARACTER.test(value)) {
            return false;
          }
          const length = Array.from(value).length;
          return length >= 1 && length <= maxCodePoints;
        },
        defaultMessage: () =>
          `$property must be 1 to ${maxCodePoints} characters long and contain no control characters`,
      },
    });
  };
}
