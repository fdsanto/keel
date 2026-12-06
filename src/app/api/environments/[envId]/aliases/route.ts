import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getControlPlaneService,
  handleApiError,
} from "@/lib/control-plane/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createAliasSchema = z.object({
  source: z.string().min(1).max(60),
  externalName: z.string().min(1).max(160),
  canonicalService: z.string().min(1).max(160),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ envId: string }> }
) {
  try {
    const { envId } = await context.params;
    const aliases = await getControlPlaneService().listServiceAliases(envId);
    return NextResponse.json({ aliases });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ envId: string }> }
) {
  try {
    const { envId } = await context.params;
    const body = createAliasSchema.parse(await request.json());
    const alias = await getControlPlaneService().createServiceAlias(
      envId,
      body
    );
    return NextResponse.json({ alias }, { status: 201 });
  } catch (error) {
    return handleApiError(error);
  }
}
