import { NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/control-plane/runtime";
import { getRuntimeDeps } from "@/lib/runtime";
import { performIncidentAction } from "@/lib/timeline/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const actionSchema = z.object({
  action: z.enum(["approve_rollback", "dismiss"]),
  changeEventId: z.string().min(1).optional(),
  triggeredBy: z.string().min(1).max(80).optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ envId: string; incidentId: string }> }
) {
  try {
    const { envId, incidentId } = await context.params;
    const body = actionSchema.parse(await request.json());
    const result = await performIncidentAction(
      {
        environmentId: envId,
        incidentId,
        action: body.action,
        changeEventId: body.changeEventId,
        triggeredBy: body.triggeredBy,
      },
      getRuntimeDeps()
    );
    return NextResponse.json(result);
  } catch (error) {
    return handleApiError(error);
  }
}
