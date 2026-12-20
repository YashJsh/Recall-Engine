import type { EvalDefinition } from "../harness/run-eval.js";
import { exampleEval } from "./example.js";
import { extractionEval } from "./extraction.js";
import { retrievalEval } from "./retrieval.js";
import { updatesEval } from "./updates.js";

/** Every eval the CLI can run, by name. Later phases register theirs here. */
export const EVALS: Record<string, EvalDefinition<any>> = {
  [exampleEval.name]: exampleEval,
  [retrievalEval.name]: retrievalEval,
  [extractionEval.name]: extractionEval,
  [updatesEval.name]: updatesEval,
};
