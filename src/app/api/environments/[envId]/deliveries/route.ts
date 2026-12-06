import { NextResponse } from "next/server";
import {
  WEBHOOK_DELIVERY_STATUSES,
  type WebhookDeliveryStatus,
} from "@/lib/adapters/types";
import {
  getControlPlaneService,
  handleApiError,
} from "@/lib/control-plane/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ envId: string }> }
) {
  try {
    const { envId } = await context.params;
    const { searchParams } = new URL(request.url);
    const source = searchParams.get("source") || undefined;
    const rawType = searchParams.get("type");
    const eventType =
      rawType === "symptom" || rawType === "change" ? rawType : undefined;
    const rawStatus = searchParams.get("status");
    const status =
      rawStatus &&
      (WEBHOOK_DELIVERY_STATUSES as readonly string[]).includes(rawStatus)
        ? (rawStatus as WebhookDeliveryStatus)
        : undefined;

    const deliveries = await getControlPlaneService().listWebhookDeliveries(
      envId,
      { source, eventType, status, limit: 50 }
    );
    return NextResponse.json({ deliveries });
  } catch (error) {
    return handleApiError(error);
  }
}
