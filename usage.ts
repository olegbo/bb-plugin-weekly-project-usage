export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

type Counters = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

export type Usage = { input: number; cached: number; output: number; tokens: number };

function inclusiveInput(counters: Counters): Counters {
  // Some providers include cache traffic in input while others report it separately.
  const inputFromTotal = counters.totalTokens - counters.outputTokens;
  const inputTokens = Math.max(counters.inputTokens, Math.min(
    inputFromTotal, counters.inputTokens + counters.cachedInputTokens,
  ));
  return { ...counters, inputTokens };
}

export function increment(last: Counters, total: Counters, previous?: Counters): Usage {
  const latest = inclusiveInput(last);
  const cumulative = inclusiveInput(total);
  const baseline = previous && inclusiveInput(previous);
  // A missing or reset baseline can only substantiate the latest request.
  // When intermediate events are missing, do not date their traffic to this request.
  const delta = (field: keyof Counters) => {
    if (!baseline || cumulative.totalTokens < baseline.totalTokens || cumulative[field] < baseline[field]) {
      return latest[field];
    }
    return Math.min(latest[field], cumulative[field] - baseline[field]);
  };
  const input = delta("inputTokens");
  const output = delta("outputTokens");
  return {
    input,
    cached: Math.min(input, delta("cachedInputTokens")),
    output,
    tokens: input + output,
  };
}
