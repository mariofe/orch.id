/**
 * Token counting. Providers here are CLIs that report usage only after a
 * run, so prompts are budgeted with an estimate. Plug in an exact counter
 * where one exists.
 */
export interface TokenCounter {
  readonly name: string;
  /** True when counts are exact for the target model. */
  readonly exact: boolean;
  count(text: string): number;
}

/**
 * Conservative heuristic: about 3.5 characters per token for ASCII text
 * (English prose is ~4, code and JSON nearer 3), and one token per non-ASCII
 * code point (CJK and similar scripts often tokenize at about 1 per char).
 * Errs high so budgets hold.
 */
export class HeuristicTokenCounter implements TokenCounter {
  readonly name = 'heuristic';
  readonly exact = false;

  constructor(private readonly charsPerToken = 3.5) {
    if (!(charsPerToken > 0)) throw new RangeError('charsPerToken must be positive');
  }

  count(text: string): number {
    if (text.length === 0) return 0;
    let ascii = 0;
    let other = 0;
    for (const char of text) {
      if (char.charCodeAt(0) < 128) ascii += 1;
      else other += 1;
    }
    return Math.ceil(ascii / this.charsPerToken + other);
  }
}
