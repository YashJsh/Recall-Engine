import type { RecallMemoryScope } from "@recall/engine";
import { getRecallEngine } from "@/lib/recall";

// The tenant external ID matches the backfill in the engine's tenant_external_id migration, so the
// demo keeps the tenant (and memories) it had before ensureScope existed.
const DEMO_TENANT_EXTERNAL_ID = "recall-engine-next-demo";
const DEMO_USER_EXTERNAL_ID = "recall-engine-next-demo-user";
const DEMO_SESSION_EXTERNAL_ID = "recall-engine-next-demo-session";

type DemoRuntime = typeof globalThis & {
  __recallDemoScopePromise?: Promise<RecallMemoryScope>;
};

const demoRuntime = globalThis as DemoRuntime;

/** Finds or creates the one identity owned by this local host application. */
export function getDemoScope(): Promise<RecallMemoryScope> {
  demoRuntime.__recallDemoScopePromise ??= getRecallEngine()
    .then((recall) => recall.identities.ensureScope({
      tenant: DEMO_TENANT_EXTERNAL_ID,
      userExternalId: DEMO_USER_EXTERNAL_ID,
      sessionExternalId: DEMO_SESSION_EXTERNAL_ID,
    }))
    .catch((error: unknown) => {
      // Let the next request retry instead of caching a failure (for example, Postgres not up yet).
      demoRuntime.__recallDemoScopePromise = undefined;
      throw error;
    });
  return demoRuntime.__recallDemoScopePromise;
}
