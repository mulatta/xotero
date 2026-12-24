const PATIENCE = 60_000;
const LONGEST = 15_000;

interface Teller {
  fetching(isFetching: boolean): void;
  stuck(isStuck: boolean): void;
  wantAddress(): void;
}

export class Ranges {
  readonly #tell: Teller;
  #address: PromiseWithResolvers<string> = Promise.withResolvers();
  #url = "";
  #open = 0;
  #isStuck = false;

  constructor(url: string, tell: Teller) {
    this.#tell = tell;
    this.renew(url);
  }

  renew(url: string): void {
    this.#url = url;
    this.#address.resolve(url);
  }

  #expire(url: string): void {
    if (url === this.#url) {
      this.#url = "";
      this.#address = Promise.withResolvers();
      this.#tell.wantAddress();
    }
  }

  #say(isStuck: boolean): void {
    if (this.#isStuck !== isStuck) {
      this.#isStuck = isStuck;
      this.#tell.stuck(isStuck);
    }
  }

  async #piece(url: string, begin: number, end: number): Promise<Uint8Array | number | null> {
    const late = setTimeout(() => this.#say(true), LONGEST);
    try {
      const response = await fetch(url, {
        headers: { Range: `bytes=${begin}-${end - 1}` },
        signal: AbortSignal.timeout(PATIENCE),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
      });
      if (response.status !== 206) {
        await response.body?.cancel();
        return response.status;
      }
      const piece = new Uint8Array(await response.arrayBuffer());
      return piece.length === end - begin ? piece : null;
    } catch {
      return null;
    } finally {
      clearTimeout(late);
    }
  }

  read = async (begin: number, end: number): Promise<Uint8Array> => {
    this.#open += 1;
    if (this.#open === 1) {
      this.#tell.fetching(true);
    }
    for (let misses = 0; ; misses += 1) {
      const url = await this.#address.promise;
      const piece = await this.#piece(url, begin, end);
      if (piece instanceof Uint8Array) {
        this.#say(false);
        this.#open -= 1;
        if (this.#open === 0) {
          this.#tell.fetching(false);
        }
        return piece;
      }
      const isRefused = piece !== null && piece >= 400 && piece < 500;
      if (isRefused) {
        this.#expire(url);
      }
      if (!isRefused || misses > 0) {
        this.#say(true);
        await new Promise((resolve) => setTimeout(resolve, Math.min(500 * 2 ** misses, LONGEST)));
      }
    }
  };
}
