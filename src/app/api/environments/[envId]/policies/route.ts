import { NextResponse } from "next/server";
import { z } from "zod";
import { CONNECTOR_TYPES, POLICY_MODES } from "@/lib/adapters/types";
import {
  getControlPlaneService,
  handleApiError,
} from "@/lib/control-plane/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const savePoliciesSchema = z.object({
  policies: z
    .array(
      z.object({
        connectorType: z.enum(CONNECTOR_TYPES),
        actionName: z.string().min(1),
        mode: z.enum(POLICY_MODES),
        minConfidenceScore: z.number().int().min(0).max(100),
        allowedApproverGroup: z.string().max(80).nullable(),
      })
    )
    .min(1),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ envId: string }> }
) {
  try {
    const { envId } = await context.params;
    const policies = await getControlPlaneService().listPolicyMatrix(envId);
    return NextResponse.json({ policies });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ envId: string }> }
) {
  try {
    const { envId } = await context.params;
    const body = savePoliciesSchema.parse(await request.json());
    const policies = await getControlPlaneService().savePolicies(
      envId,
      body.policies
    );
    return NextResponse.json({ policies });
  } catch (error) {
    return handleApiError(error);
  }
}
