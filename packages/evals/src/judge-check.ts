import { loadDataset } from "./harness/datasets.js";
import { createJudgeFromEnv, JudgeError, type Judge, type Verdict } from "./judges/judge.js";
import { DATASETS_DIR, JUDGE_CACHE_DIR } from "./paths.js";

/**
 * Judge check: runs a judge on hand-labeled verdicts and reports how often it agrees. Run it before
 * trusting a new judge model; a judge that is wrong makes every judged metric wrong.
 */

export interface JudgeCheckCase {
  id: string;
  question: string;
  expected: string;
  actual: string;
  /** The human verdict. */
  verdict: Verdict;
}

export interface JudgeCheckOutcome {
  total: number;
  agreed: number;
  /** Agreement on cases labeled CORRECT / WRONG separately, so an always-CORRECT judge can't hide. */
  byLabel: Record<Verdict, { total: number; agreed: number }>;
  disagreements: Array<{ id: string; expected: string; actual: string; human: Verdict; judge: Verdict | "ERROR"; detail: string }>;
}

export async function checkJudge(judge: Judge, cases: readonly JudgeCheckCase[]): Promise<JudgeCheckOutcome> {
  const outcome: JudgeCheckOutcome = {
    total: cases.length,
    agreed: 0,
    byLabel: { CORRECT: { total: 0, agreed: 0 }, WRONG: { total: 0, agreed: 0 } },
    disagreements: [],
  };
  for (const testCase of cases) {
    const label = outcome.byLabel[testCase.verdict];
    label.total += 1;
    let verdict: Verdict | "ERROR";
    let detail: string;
    try {
      const result = await judge.judge(testCase.question, testCase.expected, testCase.actual);
      verdict = result.verdict;
      detail = result.raw;
    } catch (error) {
      if (!(error instanceof JudgeError)) throw error;
      verdict = "ERROR";
      detail = error.message;
    }
    if (verdict === testCase.verdict) {
      outcome.agreed += 1;
      label.agreed += 1;
    } else {
      outcome.disagreements.push({
        id: testCase.id, expected: testCase.expected, actual: testCase.actual, human: testCase.verdict, judge: verdict, detail,
      });
    }
  }
  return outcome;
}

export function formatJudgeCheck(judge: Judge, outcome: JudgeCheckOutcome): string {
  const rate = (agreed: number, total: number) => `${agreed}/${total} (${total === 0 ? "n/a" : `${((agreed / total) * 100).toFixed(0)}%`})`;
  const lines = [
    `judge ${judge.model} at ${judge.baseUrl}`,
    `agreement: ${rate(outcome.agreed, outcome.total)}`,
    `  on CORRECT labels: ${rate(outcome.byLabel.CORRECT.agreed, outcome.byLabel.CORRECT.total)}`,
    `  on WRONG labels:   ${rate(outcome.byLabel.WRONG.agreed, outcome.byLabel.WRONG.total)}`,
  ];
  if (outcome.disagreements.length > 0) lines.push("disagreements:");
  for (const d of outcome.disagreements) {
    lines.push(`  ${d.id}: human ${d.human}, judge ${d.judge}`, `    expected: ${d.expected}`, `    actual:   ${d.actual}`);
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const dataset = await loadDataset<JudgeCheckCase>(DATASETS_DIR, "judge-check", "all");
  const judge = createJudgeFromEnv(JUDGE_CACHE_DIR);
  console.log(`dataset ${dataset.name}/${dataset.version}${dataset.released ? "" : " (unreleased)"} · ${dataset.cases.length} cases`);
  console.log(formatJudgeCheck(judge, await checkJudge(judge, dataset.cases)));
}

if (process.argv[1]?.endsWith("judge-check.js")) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
