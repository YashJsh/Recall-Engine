import type { EvalDefinition } from "../harness/run-eval.js";
import { exampleEval } from "./example.js";

/** Every eval the CLI can run, by name. Later phases register theirs here. */
export const EVALS: Record<string, EvalDefinition<any>> = {
  [exampleEval.name]: exampleEval,
};
