export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (message: string) => new AppError(400, 'BAD_REQUEST', message);
export const notFound = (message: string) => new AppError(404, 'NOT_FOUND', message);
export const conflict = (message: string) => new AppError(409, 'CONFLICT', message);

/** Reads a useful message out of whatever a database driver threw. */
export function describeError(error: unknown): { message: string; code?: string } {
  if (error instanceof AggregateError && error.errors.length > 0) {
    return describeError(error.errors[0]);
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const detail = (error as { detail?: unknown }).detail;
    const message = error.message.includes('allowPublicKeyRetrieval')
      ? 'This MySQL server will not accept the password over an unencrypted connection. Turn on TLS for this connection.'
      : error.message || String(code ?? 'Unknown database error');
    return {
      message: typeof detail === 'string' && detail ? `${message} (${detail})` : message,
      ...(code !== undefined && { code: String(code) }),
    };
  }
  return { message: String(error) };
}

/** Turns a driver error into a response the client can show. */
export function toDatabaseError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const { message, code } = describeError(error);
  return new AppError(422, code ?? 'DATABASE_ERROR', message);
}
