import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getControlPlaneService,
  handleApiError,
} from "@/lib/control-plane/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const secretActionSchema = z.object({
  action: z.enum(["reveal", "rotate"]),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ envId: string; connectorType: string }> }
) {
  try {
    const { envId, connectorType } = await context.params;
    const { action } = secretActionSchema.parse(await request.json());
    const result = await getControlPlaneService().manageWebhookSecret(
      envId,
      connectorType,
      action
    );
    return NextResponse.json(result);
  } catch (error) {
    return handleApiError(error);
  }
}
