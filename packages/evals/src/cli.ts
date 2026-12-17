import { parseArgs } from "node:util";
import { formatSummary } from "./harness/results.js";
import { runEval } from "./harness/run-eval.js";
import type { SplitSelection } from "./harness/datasets.js";
import { EVALS } from "./evals/index.js";

const USAGE = "usage: pnpm eval:<name> [--runs 3] [--split dev|heldout|all]";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      runs: { type: "string", default: "3" },
      split: { type: "string", default: "dev" },
    },
  });
  const name = positionals[0];
  const definition = name ? EVALS[name] : undefined;
  if (!definition) throw new Error(`Unknown eval "${name ?? ""}". Known: ${Object.keys(EVALS).join(", ")}\n${USAGE}`);
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`--runs must be a positive integer\n${USAGE}`);
  const split = values.split as SplitSelection;
  if (!["dev", "heldout", "all"].includes(split)) throw new Error(`--split must be dev, heldout or all\n${USAGE}`);

  const outcome = await runEval(definition, { runs, split, log: (line) => console.error(line) });
  console.log(formatSummary(outcome.result, outcome.comparison));
  console.log(`results: ${outcome.path}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
