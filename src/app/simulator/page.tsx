import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export default function SimulatorPage() {
  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="text-lg font-semibold tracking-tight text-zinc-100">
          Scenario Simulator
        </h1>
        <p className="mt-1 text-xs text-zinc-400">
          Fire mock P0 scenarios (noisy changes + single culprit) against
          non-production environments.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Simulator scheduled for Slice 4</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-xs text-zinc-400">
            Once Slice 4 lands, you will be able to inject synthetic symptom
            bursts and noisy change streams into QA or Staging directly from
            this view.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
