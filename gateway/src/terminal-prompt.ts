import { createInterface, type Interface } from "node:readline/promises";
import { Writable } from "node:stream";

/** The operator ended a question with Ctrl+C or Ctrl+D. */
export class PromptCancelled extends Error {
  constructor() {
    super("the question was cancelled");
  }
}

/**
 * Asks questions in the terminal. Readline itself writes every typed character to its output, whatever the terminal's
 * echo setting is. So it writes to an output that can be switched off, and that is off while a secret is typed.
 *
 * Ask one question at a time. Call close() after the last one, and before waiting for anything else.
 */
export class TerminalPrompt {
  readonly #input: NodeJS.ReadStream;
  readonly #output: NodeJS.WriteStream;
  #interface: Interface | undefined;
  #hidden = false;

  constructor(input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stdout) {
    this.#input = input;
    this.#output = output;
  }

  async ask(label: string, fallback?: string): Promise<string> {
    const suffix = fallback ? ` [${fallback}]` : "";
    const answer = (await this.#question(`${label}${suffix}: `)).trim() || fallback;
    if (!answer) throw new Error(`${label} is required`);
    return answer;
  }

  /** Shows the label, but nothing that is typed, not even its length. */
  async askSecret(label: string): Promise<string> {
    // Starting before the label is shown leaves no moment in which the terminal itself would show a character.
    this.#hidden = true;
    try {
      const answer = this.#question("");
      this.#output.write(`${label}: `);
      const value = await answer;
      if (!value) throw new Error(`${label} is required`);
      return value;
    } finally {
      // Readline remembers what was typed or deleted, and could show it at a later question.
      this.close();
      this.#hidden = false;
      this.#output.write("\n");
    }
  }

  /** Gives the terminal back, so that Ctrl+C ends the program again. Another question can follow. */
  close(): void {
    this.#interface?.close();
    this.#interface = undefined;
  }

  async #question(text: string): Promise<string> {
    const readline = (this.#interface ??= this.#open());
    let cancel = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new PromptCancelled());
      readline.once("close", cancel);
    });
    try {
      return await Promise.race([readline.question(text), cancelled]);
    } catch (error) {
      this.#interface = undefined;
      // Newer versions of Node.js also end the question themselves.
      throw error instanceof Error && error.name === "AbortError" ? new PromptCancelled() : error;
    } finally {
      readline.off("close", cancel);
    }
  }

  #open(): Interface {
    const output = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        if (this.#hidden) done();
        else this.#output.write(chunk, done);
      },
    });
    // Readline needs the width to redraw an answer that is longer than a line.
    Object.defineProperty(output, "columns", { get: () => this.#output.columns });
    // A terminal shows typed characters itself unless readline takes over, also when the output goes elsewhere.
    const readline = createInterface({ input: this.#input, output, terminal: this.#input.isTTY === true, historySize: 0 });
    // On Ctrl+Z, readline gives the terminal back before it stops the program. Where nothing can stop it, the terminal
    // would show the rest of a secret. So Ctrl+Z does nothing here.
    readline.on("SIGTSTP", () => {});
    return readline;
  }
}
