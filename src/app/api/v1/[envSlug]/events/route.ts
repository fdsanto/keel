import { NextResponse } from "next/server";
import { ingestWebhook } from "@/lib/ingest/pipeline";
import { getRuntimeDeps } from "@/lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Signed Custom Webhook endpoint: `POST /api/v1/[envSlug]/events`
 * Requires `X-Keel-Signature: sha256=<hex>` and `externalId` for idempotency.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ envSlug: string }> }
) {
  const { envSlug } = await context.params;
  const rawBody = await request.text();

  const result = await ingestWebhook(
    {
      envSlug,
      connectorParam: "custom_webhook",
      rawBody,
      headers: request.headers,
    },
    getRuntimeDeps()
  );

  return NextResponse.json(result.body, { status: result.httpStatus });
}
