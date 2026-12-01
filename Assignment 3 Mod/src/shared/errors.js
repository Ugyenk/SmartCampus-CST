// One error shape across all twenty services:
//   { "error": "OFFERING_FULL", "message": "..." }
// Agreed in the contracts and asserted by the consumer tests.

export class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (m, code = 'BAD_REQUEST') => new AppError(400, code, m);
export const unauthorised = (m = 'Authentication required') => new AppError(401, 'UNAUTHORISED', m);
export const forbidden = (m = 'Not permitted') => new AppError(403, 'FORBIDDEN', m);
export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (m, code = 'CONFLICT') => new AppError(409, code, m);

/** Express error handler. Must be registered last. */
export function errorHandler(log) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, _next) => {
    const status = err.status || 500;
    const code = err.code || 'INTERNAL_ERROR';
    if (status >= 500) log.error('unhandled error', { path: req.path, err: err.message, stack: err.stack });
    res.status(status).json({ error: code, message: err.message || 'Unexpected error' });
  };
}

/** Wraps an async route so rejected promises reach the error handler. */
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
