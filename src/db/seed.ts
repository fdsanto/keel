import { eq } from "drizzle-orm";
import { listAllCatalogActions } from "@/lib/adapters/catalog";
import { closeDb, db } from "./index";
import { actionPolicies, environments } from "./schema";

const DEFAULT_ENVIRONMENTS = [
  {
    name: "QA",
    slug: "qa",
    slackChannelId: "#keel-qa",
    autoHealPaused: false,
  },
  {
    name: "Staging",
    slug: "staging",
    slackChannelId: "#keel-staging",
    autoHealPaused: false,
  },
  {
    name: "Prod",
    slug: "prod",
    slackChannelId: "#prod-incidents",
    autoHealPaused: false,
  },
] as const;

export async function seed(): Promise<void> {
  const catalogActions = listAllCatalogActions();

  for (const envSpec of DEFAULT_ENVIRONMENTS) {
    await db
      .insert(environments)
      .values(envSpec)
      .onConflictDoNothing({ target: environments.slug });

    const [envRow] = await db
      .select()
      .from(environments)
      .where(eq(environments.slug, envSpec.slug))
      .limit(1);

    if (!envRow) {
      throw new Error(`Failed to resolve seeded environment: ${envSpec.slug}`);
    }

    for (const item of catalogActions) {
      await db
        .insert(actionPolicies)
        .values({
          environmentId: envRow.id,
          connectorType: item.connectorType,
          actionName: item.action.actionName,
          mode: "notify_only",
          minConfidenceScore: 80,
          allowedApproverGroup: null,
        })
        .onConflictDoNothing({
          target: [
            actionPolicies.environmentId,
            actionPolicies.connectorType,
            actionPolicies.actionName,
          ],
        });
    }
  }
}

const isDirectExecution =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  process.argv[1].endsWith("seed.ts");

if (isDirectExecution) {
  seed()
    .then(async () => {
      console.log("Keel seed complete (qa, staging, prod + default notify_only policies).");
      await closeDb();
    })
    .catch(async (err) => {
      console.error("Keel seed failed:", err);
      await closeDb();
      process.exit(1);
    });
}
