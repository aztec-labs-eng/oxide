/** A dependency refused the request (`rejected`) or could not answer it (`unavailable`). */
export class UpstreamError extends Error {
  constructor(
    readonly kind: 'rejected' | 'unavailable',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
