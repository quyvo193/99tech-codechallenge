import { type NextFunction, type Request, type Response } from 'express';
import { ZodError } from 'zod';

/**
 * An error the client is allowed to see, carrying a stable machine-readable
 * `code` alongside the human-readable message. Clients should branch on
 * `code`; `message` is free to be reworded.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

interface BodyParserError extends Error {
  type: string;
}

const isBodyParserError = (err: unknown): err is BodyParserError =>
  err instanceof Error && typeof (err as Partial<BodyParserError>).type === 'string';

export function notFound(req: Request, res: Response) {
  res.status(404).json({
    error: { code: 'ROUTE_NOT_FOUND', message: `Cannot ${req.method} ${req.path}` },
  });
}

export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction) {
  // Express cannot rewrite a response it has already started sending; handing
  // it back lets the default handler destroy the socket rather than throwing.
  if (res.headersSent) return next(err);

  if (err instanceof ZodError) {
    return res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        details: err.issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
        })),
      },
    });
  }

  if (isBodyParserError(err)) {
    if (err.type === 'entity.parse.failed') {
      return res
        .status(400)
        .json({ error: { code: 'INVALID_JSON', message: 'Invalid JSON body' } });
    }

    if (err.type === 'entity.too.large') {
      return res
        .status(413)
        .json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' } });
    }
  }

  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  }

  // Anything reaching here is a bug. Log it in full, tell the client nothing:
  // stack traces and driver messages are an information leak.
  logUnexpected(req, err);

  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
}

function logUnexpected(req: Request, err: unknown) {
  const log = (req as Request & { log?: { error: (obj: unknown, msg: string) => void } }).log;

  if (log) {
    log.error({ err }, 'Unhandled error');
    return;
  }

  console.error(err);
}
