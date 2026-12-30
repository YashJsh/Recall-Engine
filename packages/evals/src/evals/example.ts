import { mean, reciprocalRank, recallAtK } from "../metrics/index.js";
import type { EvalDefinition } from "../harness/run-eval.js";

/** A fact to save and a question whose top results should include it. */
export interface ExampleCase {
  id: string;
  fact: string;
  query: string;
}

const TOP_K = 3;

/**
 * Trivial end-to-end eval that proves the harness works: save each case's fact, then check that
 * retrieving with its query ranks that fact in the top 3. No model calls, so it runs without keys.
 */
export const exampleEval: EvalDefinition<ExampleCase> = {
  name: "example",
  dataset: "example",
  engineOptions: { semanticMemoryTopK: TOP_K, semanticMemoryScoreThreshold: 0 },
  async run({ engine, scope, cases }) {
    const userScope = { tenantId: scope.tenantId, userId: scope.userId };
    const conversation = await engine.conversations.create(scope, "example eval");
    const factIds = new Map<string, string>();
    for (const testCase of cases) {
      const { appended } = await engine.conversations.appendMessages(scope, conversation.id, [
        { role: "user", content: testCase.fact },
      ]);
      const message = appended[0];
      if (!message) throw new Error(`case ${testCase.id}: fact message was not saved`);
      const fact = await engine.semanticMemory.saveFact({
        scope: userScope,
        content: testCase.fact,
        category: "identity_personal_life",
        sourceConversationId: conversation.id,
        sourceMessageId: message.id,
      });
      factIds.set(testCase.id, fact.id);
    }

    const recalls: Array<number | null> = [];
    const reciprocalRanks: Array<number | null> = [];
    const caseResults = [];
    for (const testCase of cases) {
      const expectedId = factIds.get(testCase.id)!;
      const retrieved = await engine.semanticMemory.retrieve(userScope, testCase.query, { limit: TOP_K, scoreThreshold: 0 });
      const ranked = retrieved.map((memory) => memory.semanticMemoryId);
      const recall = recallAtK(ranked, [expectedId], TOP_K);
      recalls.push(recall);
      reciprocalRanks.push(reciprocalRank(ranked, [expectedId]));
      caseResults.push({
        id: testCase.id,
        split: testCase.split,
        input: { query: testCase.query },
        expected: testCase.fact,
        actual: retrieved.map((memory) => memory.content),
        pass: recall === 1,
      });
    }
    return {
      metrics: { [`recall@${TOP_K}`]: mean(recalls), mrr: mean(reciprocalRanks) },
      cases: caseResults,
    };
  },
};
