import { z } from 'zod';

const label = z.string().refine((value) => !!value.trim());
export const questionSchema = z.object({
  question: label,
  options: z.array(z.union([label, z.object({ label, value: label.optional() })])).nullish(),
  multiSelect: z.boolean().optional(),
});

export function questionCard(items: ReturnType<typeof answerItem>[]) {
  return {
    presentation: {
      kind: 'questions',
      status: items.every((item) => item.skipped) ? 'skipped' : 'answered',
      items,
    } as const,
    text: items.map((item) => item.answers.join(', ') || '(skipped)').join('\n'),
  };
}

// A longer label may consume the beginning of the next one. Prefer the longest
// choice that leaves a fully parseable suffix, then fall back to a free-form tail.
function splitChoices(text: string, options: string[]) {
  const labels = options.sort((a, b) => b.length - a.length);
  const starts = [0, ...Array.from(text.matchAll(/, /g), (match) => match.index + 2)];
  const complete = new Map<number, string>();
  for (const start of starts.reverse()) {
    const match = labels.find((label) => {
      const end = start + label.length;
      return (
        text.startsWith(label, start) &&
        (end === text.length || (text.startsWith(', ', end) && complete.has(end + 2)))
      );
    });
    if (match) complete.set(start, match);
  }
  const answers: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    const match =
      complete.get(offset) ?? labels.find((label) => text.startsWith(label + ', ', offset));
    if (!match) return [...answers, text.slice(offset)];
    answers.push(match);
    offset += match.length + 2;
  }
  return answers;
}

export function answerItem(
  { question, options, multiSelect }: z.infer<typeof questionSchema>,
  value?: string | string[],
) {
  let writeIn = false;
  let answers = value ?? [];
  const labels = new Map<string, string>();
  for (const option of options ?? []) {
    if (typeof option === 'string') labels.set(option, option);
    else {
      labels.set(option.label, option.label);
      if (option.value) labels.set(option.value, option.label);
    }
  }
  if (typeof answers === 'string') {
    const text = answers
      .trim()
      .replace(/\(write-in\)$/i, '')
      .trimEnd();
    writeIn = text !== answers.trim();
    answers =
      !text || /^\(skipped\)$/i.test(text)
        ? []
        : multiSelect && labels.size
          ? splitChoices(text, [...labels.keys()])
          : [text];
  }
  if (!answers.length) return { question, answers: [], skipped: true };
  if (labels.size) {
    if (answers.some((answer) => !labels.has(answer))) writeIn = true;
    answers = answers.map((answer) => labels.get(answer) ?? answer);
  }
  return { question, answers, ...(writeIn && { writeIn }) };
}

export function explicitSkip(text: string) {
  return /^(?:user (?:declined|skipped)|no answers provided)\b/i.test(text);
}

const questions = z.array(questionSchema).min(1);
const answerMap = z.record(z.string(), z.union([z.string(), z.array(label)]));
const annotations = z.record(z.string(), z.object({ unanswered: z.unknown().optional() }));

function textAnswers(text: string) {
  if (explicitSkip(text)) return {};
  if (text.startsWith('{')) {
    try {
      const result = JSON.parse(text);
      if (!Object.keys(result).length) return;
      return answerMap.safeParse(result.answers ?? result).data;
    } catch {
      return;
    }
  }
  const prefix = 'User has answered your questions:';
  if (!text.startsWith(prefix)) return;
  let rest = text.slice(prefix.length).trimStart();
  const entries = new Map<string, string>();
  const unquote = (value: string) => value.replace(/\\(["\\])/g, '$1');
  while (rest) {
    const pair = /^"((?:[^"\\]|\\.)+)"\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(rest);
    if (!pair) return;
    const key = unquote(pair[1]);
    if (entries.has(key)) return;
    entries.set(key, unquote(pair[2]));
    rest = rest.slice(pair[0].length).trimStart();
    if (!rest || /^\.(?: You can now continue(?: with the user's answers in mind)?\.)?$/.test(rest))
      return Object.fromEntries(entries);
    if (!rest.startsWith(',')) return;
    rest = rest.slice(1).trimStart();
  }
}

// Claude and ZCode key AskUserQuestion results by the full question, not its header.
export function askUserQuestion(raw: unknown, text: string, result?: Record<string, unknown>) {
  const prompts = questions.safeParse(raw).data;
  if (!prompts) return;
  const structured = answerMap.safeParse(result?.answers).data;
  const response = typeof result?.response === 'string' ? result.response.trim() : '';
  if (response && (!structured || !Object.keys(structured).length)) {
    if (prompts.length !== 1) return;
    return questionCard([{ question: prompts[0].question, answers: [response], writeIn: true }]);
  }
  const notes = annotations.safeParse(result?.annotations).data;
  const unanswered = (key: string) => {
    const reason = notes?.[key]?.unanswered;
    return reason === 'skipped' || reason === 'replied_in_chat' || reason === 'dismissed';
  };
  const answers = structured ?? textAnswers(text.trim());
  if (!answers && !prompts.every((prompt) => unanswered(prompt.question))) return;
  const keys = new Set(prompts.map((prompt) => prompt.question));
  if (keys.size !== prompts.length || Object.keys(answers ?? {}).some((key) => !keys.has(key)))
    return;
  return questionCard(
    prompts.map((prompt) => {
      const key = prompt.question;
      const answer = answers && Object.hasOwn(answers, key) ? answers[key] : undefined;
      return answerItem(
        prompt,
        unanswered(key) || answer === '[No preference]' ? undefined : answer,
      );
    }),
  );
}
