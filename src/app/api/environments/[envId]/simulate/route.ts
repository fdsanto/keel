import { NextResponse } from "next/server";
import { z } from "zod";
import { handleApiError } from "@/lib/control-plane/runtime";
import { getRuntimeDeps } from "@/lib/runtime";
import { runSimulatorScenario } from "@/lib/simulator/runner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const simulateSchema = z.object({
  scenarioId: z.enum([
    "flag_vs_deploy_tiebreaker",
    "tenant_setting_culprit",
    "stateful_hard_block",
  ]),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ envId: string }> }
) {
  try {
    const { envId } = await context.params;
    const { scenarioId } = simulateSchema.parse(await request.json());
    const runtimeDeps = getRuntimeDeps();
    const result = await runSimulatorScenario(
      { environmentId: envId, scenarioId },
      {
        repository: runtimeDeps.repository,
        guardrailStore: runtimeDeps.guardrailStore,
        healthCheckScheduler: runtimeDeps.healthCheckScheduler,
      }
    );
    return NextResponse.json(result);
  } catch (error) {
    return handleApiError(error);
  }
}
