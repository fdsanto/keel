import Link from "next/link";
import { ArrowRight, Plug, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export default function IncidentTimelinePage() {
  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="text-lg font-semibold tracking-tight text-zinc-100">
          Incident Timeline
        </h1>
        <p className="mt-1 text-xs text-zinc-400">
          Chronological feed of symptoms, changes, active incidents, and
          rollback audit records.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>No incidents recorded yet</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-xs text-zinc-400">
            Connect a symptom source and a change source, then configure action
            policies for this environment. The live Incident Timeline and Slack
            cards arrive in Slice 4.
          </p>
          <div className="flex flex-wrap gap-2">
            <Link href="/integrations">
              <Button size="sm">
                <Plug className="h-3.5 w-3.5" />
                Configure Integrations
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            </Link>
            <Link href="/guardrails">
              <Button size="sm" variant="outline">
                <ShieldCheck className="h-3.5 w-3.5" />
                Policies &amp; Guardrails
              </Button>
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
