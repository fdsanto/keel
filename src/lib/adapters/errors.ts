/**
 * Raised by adapters when an incoming webhook payload fails JSON parsing or
 * schema validation (mapped to HTTP 400 by the ingestion pipeline).
 */
export class WebhookPayloadError extends Error {
  constructor(
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "WebhookPayloadError";
  }
}
