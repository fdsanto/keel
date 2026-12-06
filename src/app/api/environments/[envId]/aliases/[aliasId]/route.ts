import { NextResponse } from "next/server";
import {
  getControlPlaneService,
  handleApiError,
} from "@/lib/control-plane/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ envId: string; aliasId: string }> }
) {
  try {
    const { envId, aliasId } = await context.params;
    await getControlPlaneService().deleteServiceAlias(envId, aliasId);
    return NextResponse.json({ deleted: true });
  } catch (error) {
    return handleApiError(error);
  }
}
