/**
 * Maps a model's streamed answer back to the sentences that were asked for.
 *
 * Agreed format: one line per sentence, `[n] translation`, n = 1..count in
 * order. This parser is deliberately forgiving about everything a model
 * actually gets wrong, and strict about the one thing that matters: text is
 * only ever attributed to a sentence whose marker introduced it.
 *
 *  - text before the first marker (a preamble) is dropped;
 *  - a marker is recognised only at the start of a line, only for a number in
 *    range, and only once: `[2]` inside a translation, or a repeated marker,
 *    is ordinary text / ignored;
 *  - a line break inside one translation is joined with a space;
 *  - with exactly one sentence the marker is optional: unmarked text is that sentence;
 *  - a sentence the model skipped, merged into its neighbour, or left empty is
 *    reported as missing by `end()`, so the caller can ask again for just that one.
 *
 * Streaming: `onDelta(index, text)` is called as soon as text is known to
 * belong to a sentence (a possible marker at a line start is held back until
 * it is resolved; trailing whitespace is held back so the final text is
 * trimmed). `onDone(index, fullText)` is called when a sentence is complete.
 * Indices are zero-based.
 */
export class NumberedOutputParser {
  private buf = '';
  private atLineStart = true;
  /** A line break was seen inside the current sentence and not yet rendered. */
  private pendingBreak = false;
  private current: number | null = null;
  private readonly texts: string[];
  private readonly started: boolean[];
  private readonly finished: boolean[];
  private sawMarker = false;
  /** Characters the model wrote that belong to no sentence (a preamble, stray lines). */
  droppedChars = 0;

  constructor(
    private readonly count: number,
    private readonly onDelta: (index: number, delta: string) => void,
    private readonly onDone: (index: number, text: string) => void,
  ) {
    this.texts = Array.from({ length: count }, () => '');
    this.started = Array.from({ length: count }, () => false);
    this.finished = Array.from({ length: count }, () => false);
    if (count === 1) {
      this.current = 0;
      this.started[0] = true;
    }
  }

  push(chunk: string): void {
    this.buf += chunk;
    this.drain(false);
  }

  /** The answer is complete. Returns the zero-based indices that got no translation. */
  end(): number[] {
    this.drain(true);
    this.finishCurrent();
    const missing: number[] = [];
    for (let i = 0; i < this.count; i++) if (!this.finished[i]) missing.push(i);
    return missing;
  }

  /** Indices completed so far. */
  isDone(index: number): boolean {
    return this.finished[index] === true;
  }

  private drain(final: boolean): void {
    for (;;) {
      if (this.atLineStart) {
        const marker = /^[ \t]*\[(\d{1,4})\][ \t]?/.exec(this.buf);
        if (marker) {
          // `[12` followed later by `3]` cannot happen (the bracket closed), but `[1] ` may still gain its space.
          if (!final && marker[0].length === this.buf.length && !/[ \t]$/.test(marker[0])) return;
          const index = Number(marker[1]) - 1;
          if (this.acceptsMarker(index)) {
            this.finishCurrent();
            this.current = index;
            this.started[index] = true;
            this.sawMarker = true;
            this.pendingBreak = false;
            this.buf = this.buf.slice(marker[0].length);
            this.atLineStart = false;
            continue;
          }
          if (this.isRepeatedMarker(index)) {
            // The model started a sentence again: ignore the rest of that line.
            const nl = this.buf.indexOf('\n');
            if (nl === -1) {
              if (!final) return;
              this.buf = '';
              return;
            }
            this.buf = this.buf.slice(nl + 1);
            continue;
          }
          // Not one of ours (out of range): plain text.
        } else if (!final && /^[ \t]*(\[\d{0,4})?$/.test(this.buf)) {
          return; // could still become a marker
        } else if (/^[ \t]*\n/.test(this.buf)) {
          this.buf = this.buf.replace(/^[ \t]*\n/, ''); // blank line
          continue;
        }
        if (this.buf === '') return;
        this.atLineStart = false;
      }

      const nl = this.buf.indexOf('\n');
      if (nl === -1) {
        // Hold trailing whitespace back: it is either followed by more text or trimmed.
        const keep = final ? '' : (/[ \t\r]+$/.exec(this.buf)?.[0] ?? '');
        this.emit(this.buf.slice(0, this.buf.length - keep.length));
        this.buf = keep;
        if (final) this.buf = '';
        return;
      }
      this.emit(this.buf.slice(0, nl).replace(/[ \t\r]+$/, ''));
      this.buf = this.buf.slice(nl + 1);
      this.atLineStart = true;
      this.pendingBreak = true;
    }
  }

  private acceptsMarker(index: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) return false;
    if (this.finished[index]) return false;
    // The single-sentence case starts "started" without a marker; its marker is still welcome while it has no text.
    return !this.started[index] || (this.texts[index] === '' && index === this.current && !this.sawMarker);
  }

  private isRepeatedMarker(index: number): boolean {
    return Number.isInteger(index) && index >= 0 && index < this.count && (this.finished[index] === true || this.started[index] === true);
  }

  private emit(raw: string): void {
    const index = this.current;
    if (index === null) {
      this.droppedChars += raw.length; // preamble
      return;
    }
    let text = raw.replace(/\r/g, '');
    if (this.texts[index] === '') text = text.trimStart();
    if (text === '') return;
    if (this.pendingBreak && this.texts[index] !== '') {
      const needsSpace = !/\s$/.test(this.texts[index]!) && !/^\s/.test(text) && !(isUnspaced(this.texts[index]!.at(-1)!) || isUnspaced(text[0]!));
      if (needsSpace) text = ` ${text}`;
    }
    this.pendingBreak = false;
    this.texts[index] += text;
    this.onDelta(index, text);
  }

  private finishCurrent(): void {
    const index = this.current;
    this.current = null;
    if (index === null || this.finished[index]) return;
    const text = this.texts[index]!.trim();
    if (text === '') {
      this.started[index] = this.count === 1; // an empty line is as good as no line
      return;
    }
    this.finished[index] = true;
    this.onDone(index, text);
  }
}

/** Scripts written without spaces between words (Han, kana, full-width forms). */
function isUnspaced(char: string): boolean {
  return /[⺀-ヿ㐀-鿿豈-﫿＀-￯]/.test(char);
}
