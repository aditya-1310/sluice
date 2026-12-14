import { StringDecoder } from "node:string_decoder";

/**
 * Incremental parser for Server-Sent Events, the format LLM providers stream in.
 *
 * Network chunks do not line up with events: one chunk can hold several events,
 * and one event (or even one multi-byte character) can be split across chunks.
 * Feed chunks in as they arrive; `push` returns the data of every event that
 * the chunk completed.
 *
 * Only `data:` fields are returned. Lines ending in a bare carriage return
 * (no line feed) are not supported; no provider sends them.
 */
export class SseParser {
  readonly #decoder = new StringDecoder("utf8");
  /** Text received so far that does not yet end in a newline. */
  #partialLine = "";
  /** `data:` lines of the event currently being received. */
  #dataLines: string[] = [];

  push(chunk: Uint8Array | string): string[] {
    // Text held back from earlier pushes contains no newline, so only the new text needs searching.
    const searchFrom = this.#partialLine.length;
    this.#partialLine += typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
    const events: string[] = [];
    let lineStart = 0;
    for (
      let newline = this.#partialLine.indexOf("\n", searchFrom);
      newline >= 0;
      newline = this.#partialLine.indexOf("\n", lineStart)
    ) {
      let line = this.#partialLine.slice(lineStart, newline);
      lineStart = newline + 1;
      if (line.endsWith("\r")) line = line.slice(0, -1);

      if (line === "") {
        // A blank line ends the event.
        if (this.#dataLines.length > 0) {
          events.push(this.#dataLines.join("\n"));
          this.#dataLines = [];
        }
      } else if (line.startsWith("data:")) {
        this.#dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
      } else if (line === "data") {
        // A field name with no colon has an empty value.
        this.#dataLines.push("");
      }
      // Comments (":...") and other fields (event:, id:, retry:) are ignored.
    }
    this.#partialLine = this.#partialLine.slice(lineStart);
    return events;
  }
}
