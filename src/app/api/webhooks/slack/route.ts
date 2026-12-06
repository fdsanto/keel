import { NextResponse } from "next/server";
import { handleSlackInteraction } from "@/lib/adapters/slack";
import { getRuntimeDeps } from "@/lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Slack Interactive Actions endpoint (`POST /api/webhooks/slack`).
 * Reads raw form-encoded body for X-Slack-Signature HMAC verification.
 */
export async function POST(request: Request) {
  const rawBody = await request.text();
  const result = await handleSlackInteraction(
    rawBody,
    request.headers,
    getRuntimeDeps()
  );
  return NextResponse.json(result.body, { status: result.httpStatus });
}
