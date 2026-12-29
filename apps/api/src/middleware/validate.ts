import { z } from 'zod';
import { ApiError } from '@scope/shared';

/** Parse untrusted input and expose field-level validation errors. */
export function validate<S extends z.ZodTypeAny>(schema: S, data: unknown): z.output<S> {
  const result = schema.safeParse(data);
  if (!result.success) throw new ApiError('BAD_REQUEST', 'Invalid request', { issues: result.error.issues });
  return result.data;
}
