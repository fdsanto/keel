import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getControlPlaneService,
  handleApiError,
} from "@/lib/control-plane/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const patchEnvSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  slug: z.string().min(1).max(50).optional(),
  slackChannelId: z.string().max(80).nullable().optional(),
  autoHealPaused: z.boolean().optional(),
  rateLimitMaxRollbacks: z.number().int().min(1).max(50).optional(),
  rateLimitWindowMinutes: z.number().int().min(5).max(1440).optional(),
  cooldownOnHealthCheckFailure: z.boolean().optional(),
  cooldownMinutes: z.number().int().min(1).max(1440).optional(),
});

export async function PATCH(
  request: Request,
  context: { params: Promise<{ envId: string }> }
) {
  try {
    const { envId } = await context.params;
    const body = patchEnvSchema.parse(await request.json());
    const environment = await getControlPlaneService().updateEnvironment(
      envId,
      body
    );
    return NextResponse.json({ environment });
  } catch (error) {
    return handleApiError(error);
  }
}
