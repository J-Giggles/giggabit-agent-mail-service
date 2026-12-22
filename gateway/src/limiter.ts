/** Runs a bounded number of tasks at once. Others wait in order, up to a queue size and a deadline. */
export class Limiter {
  readonly #refuse: () => Error;
  readonly #maxQueue: number;
  readonly #maxRunning: number;
  readonly #waiting: Array<() => void> = [];
  #running = 0;

  /** `refuse` makes the error for a task that cannot wait. */
  constructor(maxRunning: number, maxQueue: number, refuse: () => Error) {
    this.#maxRunning = maxRunning;
    this.#maxQueue = maxQueue;
    this.#refuse = refuse;
  }

  get running(): number {
    return this.#running;
  }

  async run<T>(maxWaitMs: number, task: () => Promise<T>): Promise<T> {
    if (this.#running < this.#maxRunning) this.#running += 1;
    else await this.#wait(maxWaitMs);
    try {
      return await task();
    } finally {
      // A waiting task takes over this slot, so a newcomer cannot get in between.
      const next = this.#waiting.shift();
      if (next) next();
      else this.#running -= 1;
    }
  }

  #wait(maxWaitMs: number): Promise<void> {
    if (this.#waiting.length >= this.#maxQueue) throw this.#refuse();
    return new Promise((resolve, reject) => {
      const start = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.#waiting.splice(this.#waiting.indexOf(start), 1);
        reject(this.#refuse());
      }, Math.max(0, maxWaitMs));
      this.#waiting.push(start);
    });
  }
}
