import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/control-plane/runtime";
import { getRuntimeDeps } from "@/lib/runtime";
import { getEnvironmentTimeline } from "@/lib/timeline/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ envId: string }> }
) {
  try {
    const { envId } = await context.params;
    const runtimeDeps = getRuntimeDeps();
    const timeline = await getEnvironmentTimeline(
      envId,
      runtimeDeps.guardrailStore
    );
    return NextResponse.json(timeline);
  } catch (error) {
    return handleApiError(error);
  }
}
