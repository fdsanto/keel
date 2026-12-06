import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getControlPlaneService,
  handleApiError,
} from "@/lib/control-plane/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const saveConnectorSchema = z.object({
  enabled: z.boolean().optional(),
  credentials: z.record(z.string(), z.string().nullable()).optional(),
});

export async function PUT(
  request: Request,
  context: { params: Promise<{ envId: string; connectorType: string }> }
) {
  try {
    const { envId, connectorType } = await context.params;
    const body = saveConnectorSchema.parse(await request.json());
    const connector = await getControlPlaneService().saveConnectorConfig(
      envId,
      connectorType,
      body
    );
    return NextResponse.json({ connector });
  } catch (error) {
    return handleApiError(error);
  }
}
