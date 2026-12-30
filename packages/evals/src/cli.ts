import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { formatSummary } from "./harness/results.js";
import { runEval } from "./harness/run-eval.js";
import type { SplitSelection } from "./harness/datasets.js";
import { EVALS } from "./evals/index.js";

async function main(): Promise<void> {
  const name = process.argv[2];
  const definition = name ? EVALS[name] : undefined;
  if (!definition) throw new Error(`Unknown eval "${name ?? ""}". Known: ${Object.keys(EVALS).join(", ")}`);

  const evalFlags = definition.flags ?? {};
  const usage = [
    `usage: pnpm eval:${definition.name} [--runs ${definition.defaultRuns ?? 3}] [--split dev|heldout|all] [--dataset-version vN] [--cases id,id]`,
    ...Object.entries(evalFlags).map(([flag, { type, description }]) => `  --${flag}${type === "string" ? " <value>" : ""}  ${description}`),
  ].join("\n");
  const options: ParseArgsOptionsConfig = {
    runs: { type: "string" },
    split: { type: "string", default: "dev" },
    "dataset-version": { type: "string" },
    cases: { type: "string" },
    help: { type: "boolean" },
  };
  for (const [flag, { type }] of Object.entries(evalFlags)) options[flag] = { type };
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({ args: process.argv.slice(3), options }) as { values: Record<string, string | boolean | undefined> });
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${usage}`);
  }
  if (values.help) {
    console.log(usage);
    return;
  }

  const runs = values.runs === undefined ? undefined : Number(values.runs);
  if (runs !== undefined && (!Number.isInteger(runs) || runs < 1)) throw new Error(`--runs must be a positive integer\n${usage}`);
  const split = values.split as SplitSelection;
  if (!["dev", "heldout", "all"].includes(split)) throw new Error(`--split must be dev, heldout or all\n${usage}`);
  const datasetVersion = values["dataset-version"] as string | undefined;
  if (datasetVersion !== undefined && !/^v\d+$/.test(datasetVersion)) throw new Error(`--dataset-version must look like v2\n${usage}`);
  const caseIds = (values.cases as string | undefined)?.split(",").map((id) => id.trim()).filter(Boolean);
  const flags = Object.fromEntries(Object.keys(evalFlags).map((flag) => [flag, values[flag]]));

  const outcome = await runEval(definition, {
    ...(runs === undefined ? {} : { runs }),
    split,
    ...(datasetVersion === undefined ? {} : { datasetVersion }),
    ...(caseIds === undefined ? {} : { caseIds }),
    flags,
    log: (line) => console.error(line),
  });
  console.log(formatSummary(outcome.result, outcome.comparison));
  const report = definition.report?.(outcome.result, flags);
  if (report) console.log(`\n${report}`);
  console.log(`\nresults: ${outcome.path}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
