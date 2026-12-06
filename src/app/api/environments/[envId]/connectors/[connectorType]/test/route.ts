import { NextResponse } from "next/server";
import {
  getControlPlaneService,
  handleApiError,
} from "@/lib/control-plane/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _request: Request,
  context: { params: Promise<{ envId: string; connectorType: string }> }
) {
  try {
    const { envId, connectorType } = await context.params;
    const result = await getControlPlaneService().testConnectorConnection(
      envId,
      connectorType
    );
    return NextResponse.json(result);
  } catch (error) {
    return handleApiError(error);
  }
}
