import { BACKGROUND_ENGINE } from '../../config/models';
import { RubricItem } from '../../types/quiz';
import { generateJson, TokenCount, ZERO_TOKENS } from './vertex';

export interface TheoryQuestionForGrading {
  questionId: string;
  prompt: string;
  studentAnswer: string;
  rubric: RubricItem[];
}

export interface GradedTheoryResult {
  questionId: string;
  score: number;
  feedback: string;
  breakdown: { criteria: string; earned: number }[];
}

const GRADE_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          questionId: { type: 'string' },
          score: { type: 'integer' },
          feedback: { type: 'string' },
          breakdown: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                criteria: { type: 'string' },
                earned: { type: 'integer' },
              },
              required: ['criteria', 'earned'],
            },
          },
        },
        required: ['questionId', 'score', 'feedback', 'breakdown'],
      },
    },
  },
  required: ['results'],
};

export const gradeTheoryQuestions = async (
  items: TheoryQuestionForGrading[]
): Promise<{ results: GradedTheoryResult[]; tokens: TokenCount }> => {
  if (!items.length) return { results: [], tokens: ZERO_TOKENS };

  const promptText = items
    .map(
      (item, idx) =>
        `Question ${idx + 1} (ID: ${item.questionId}):\nPrompt: ${item.prompt}\nRubric:\n${item.rubric
          .map((r) => `- [Max ${r.points} pts]: ${r.criteria}`)
          .join('\n')}\nStudent's Answer:\n"${item.studentAnswer.trim() || '(No answer provided)'}"\n`
    )
    .join('\n---\n');

  try {
    const { data, tokens } = await generateJson<{ results: GradedTheoryResult[] }>({
      engine: BACKGROUND_ENGINE,
      temperature: 0.1,
      json: GRADE_SCHEMA,
      system:
        'You are an expert university examiner grading open-ended theory exam questions. ' +
        "For each question, grade the student's answer strictly and fairly against the provided rubric. " +
        'Each question has a maximum score of 10 points. ' +
        'Assign points earned for each rubric criterion, then calculate the total score (0 to 10). Deduct points if specific technical concepts or details required by the criterion are omitted or only vaguely mentioned. ' +
        'Provide a concise, constructive explanation in `feedback` noting what was well explained and specifically what points or details were missing.',
      prompt: promptText,
    });

    return { results: data.results ?? [], tokens };
  } catch (error) {
    console.error('Error in gradeTheoryQuestions:', (error as Error).message);
    return {
      results: items.map((item) => ({
        questionId: item.questionId,
        score: 0,
        feedback: 'Evaluation could not be completed automatically.',
        breakdown: item.rubric.map((r) => ({ criteria: r.criteria, earned: 0 })),
      })),
      tokens: ZERO_TOKENS,
    };
  }
};
