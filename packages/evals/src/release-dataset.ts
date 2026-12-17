import { releaseDataset } from "./harness/datasets.js";
import { DATASETS_DIR } from "./paths.js";

/** `pnpm --filter @recall/evals dataset:release <eval>/<version>`: freezes a dataset version. */
const [name, version] = (process.argv[2] ?? "").split("/");
if (!name || !version) {
  console.error("usage: pnpm --filter @recall/evals dataset:release <eval>/v<N>");
  process.exitCode = 1;
} else {
  releaseDataset(DATASETS_DIR, name, version).then(
    (hash) => console.log(`released ${name}/${version} (${hash})`),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    },
  );
}
