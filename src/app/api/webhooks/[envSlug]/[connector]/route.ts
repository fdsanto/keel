import { NextResponse } from "next/server";
import { ingestWebhook } from "@/lib/ingest/pipeline";
import { getRuntimeDeps } from "@/lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: Request,
  context: { params: Promise<{ envSlug: string; connector: string }> }
) {
  const { envSlug, connector } = await context.params;
  const rawBody = await request.text();

  const result = await ingestWebhook(
    {
      envSlug,
      connectorParam: connector,
      rawBody,
      headers: request.headers,
    },
    getRuntimeDeps()
  );

  return NextResponse.json(result.body, { status: result.httpStatus });
}
