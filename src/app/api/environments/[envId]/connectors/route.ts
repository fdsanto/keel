import { NextResponse } from "next/server";
import {
  getControlPlaneService,
  handleApiError,
} from "@/lib/control-plane/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ envId: string }> }
) {
  try {
    const { envId } = await context.params;
    const connectors = await getControlPlaneService().listConnectors(envId);
    return NextResponse.json({ connectors });
  } catch (error) {
    return handleApiError(error);
  }
}
