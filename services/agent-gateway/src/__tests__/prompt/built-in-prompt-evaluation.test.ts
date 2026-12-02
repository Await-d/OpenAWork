import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_PROMPT_EVALUATION_CASES,
  evaluateBuiltInPromptCase,
} from './built-in-prompt-evaluation-cases.js';

describe('built-in prompt offline evaluation', () => {
  it('keeps the reviewed scenario set complete', () => {
    expect(BUILT_IN_PROMPT_EVALUATION_CASES).toHaveLength(34);
  });

  it.each(BUILT_IN_PROMPT_EVALUATION_CASES)('$id — $scenario', (evaluationCase) => {
    const result = evaluateBuiltInPromptCase(evaluationCase);

    expect(result.score, JSON.stringify(result, null, 2)).toBe(100);
    expect(result.passed).toBe(true);
    expect(result.missingEvidence).toEqual([]);
    expect(result.forbiddenEvidenceFound).toEqual([]);
  });

  it('reports missing and forbidden guidance instead of silently grading a weak prompt as pass', () => {
    const result = evaluateBuiltInPromptCase({
      id: 'negative-control',
      scenario: '校验评分器本身',
      promptIds: ['dialogue.coding'],
      requiredEvidence: ['__missing_guidance__'],
      forbiddenEvidence: ['快速实现导向'],
    });

    expect(result.score).toBe(0);
    expect(result.passed).toBe(false);
    expect(result.missingEvidence).toEqual(['__missing_guidance__']);
    expect(result.forbiddenEvidenceFound).toEqual(['快速实现导向']);
  });
});
