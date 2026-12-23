// Cache em memória do isolate, por dia e por chave (escopo + listas).
//
// - Entradas de outro dia são descartadas antes de qualquer leitura: nada
//   atravessa a virada do dia em America/Sao_Paulo.
// - Chamadas simultâneas da mesma chave compartilham a mesma leitura do banco
//   (coalescência em voo); falhas não ficam em cache.
// - Tamanho máximo fixo; ao lotar, sai a entrada mais antiga.

export interface CacheOutcome<T> {
  value: T;
  source: "hit" | "miss" | "coalesced";
}

interface Entry<T> {
  day: string;
  expiresAt: number;
  value: T;
}

export class DailySnapshotCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly inflight = new Map<string, Promise<T>>();

  constructor(
    private readonly maxEntries: number,
    /** Quanto tempo guardar o valor, a partir do TTL pedido; 0 não guarda. */
    private readonly ttlFor: (value: T, ttlMs: number) => number = (_value, ttlMs) => ttlMs,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get inflightSize(): number {
    return this.inflight.size;
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }

  async get(
    key: string,
    day: string,
    nowMs: number,
    ttlMs: number,
    compute: () => Promise<T>,
  ): Promise<CacheOutcome<T>> {
    for (const [entryKey, entry] of this.entries) {
      if (entry.day !== day || entry.expiresAt <= nowMs) this.entries.delete(entryKey);
    }

    const fullKey = `${day}\u0000${key}`;
    const cached = this.entries.get(fullKey);
    if (cached) return { value: cached.value, source: "hit" };

    const pending = this.inflight.get(fullKey);
    if (pending) return { value: await pending, source: "coalesced" };

    let promise: Promise<T>;
    try {
      promise = Promise.resolve(compute()); // registra o voo antes de qualquer await
    } catch (error) {
      promise = Promise.reject(error);
    }
    this.inflight.set(fullKey, promise);
    try {
      const value = await promise;
      const keepMs = this.ttlFor(value, ttlMs);
      if (keepMs > 0 && this.maxEntries > 0) {
        while (this.entries.size >= this.maxEntries) {
          const oldest = this.entries.keys().next().value;
          if (oldest === undefined) break;
          this.entries.delete(oldest);
        }
        this.entries.set(fullKey, { day, expiresAt: nowMs + keepMs, value });
      }
      return { value, source: "miss" };
    } finally {
      if (this.inflight.get(fullKey) === promise) this.inflight.delete(fullKey);
    }
  }
}
