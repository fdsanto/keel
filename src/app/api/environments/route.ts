import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getControlPlaneService,
  handleApiError,
} from "@/lib/control-plane/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createEnvSchema = z.object({
  name: z.string().min(1).max(60),
  slug: z.string().min(1).max(50),
  slackChannelId: z.string().max(80).nullable().optional(),
});

export async function GET() {
  try {
    const environments = await getControlPlaneService().listEnvironments();
    return NextResponse.json({ environments });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function POST(request: Request) {
  try {
    const body = createEnvSchema.parse(await request.json());
    const environment = await getControlPlaneService().createEnvironment({
      name: body.name,
      slug: body.slug,
      slackChannelId: body.slackChannelId ?? null,
    });
    return NextResponse.json({ environment }, { status: 201 });
  } catch (error) {
    return handleApiError(error);
  }
}
