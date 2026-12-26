import type { Config } from './config.js';

export interface UsageRecord {
  sttSeconds: number;
  translateChars: number;
  ttsChars: number;
  /** Chat model tokens of the Explain call (estimated when sent, topped up from the reported usage). */
  llmInTokens: number;
  llmOutTokens: number;
  inr: number;
}

export interface UsageStore {
  getUser(userId: string): Promise<UsageRecord>;
  getDay(isoDate: string): Promise<UsageRecord>;
  getTotal(): Promise<UsageRecord>;
  add(userId: string, isoDate: string, delta: UsageRecord): Promise<void>;
}

const empty = (): UsageRecord => ({ sttSeconds: 0, translateChars: 0, ttsChars: 0, llmInTokens: 0, llmOutTokens: 0, inr: 0 });

function accumulate(into: UsageRecord, delta: UsageRecord): void {
  into.sttSeconds += delta.sttSeconds;
  into.translateChars += delta.translateChars;
  into.ttsChars += delta.ttsChars;
  into.llmInTokens += delta.llmInTokens;
  into.llmOutTokens += delta.llmOutTokens;
  into.inr += delta.inr;
}

export class MemoryUsageStore implements UsageStore {
  private readonly users = new Map<string, UsageRecord>();
  private readonly days = new Map<string, UsageRecord>();
  private readonly total = empty();

  async getUser(userId: string): Promise<UsageRecord> {
    return { ...(this.users.get(userId) ?? empty()) };
  }

  async getDay(isoDate: string): Promise<UsageRecord> {
    return { ...(this.days.get(isoDate) ?? empty()) };
  }

  async getTotal(): Promise<UsageRecord> {
    return { ...this.total };
  }

  async add(userId: string, isoDate: string, delta: UsageRecord): Promise<void> {
    for (const [map, key] of [[this.users, userId], [this.days, isoDate]] as const) {
      let rec = map.get(key);
      if (!rec) {
        rec = empty();
        map.set(key, rec);
      }
      accumulate(rec, delta);
    }
    accumulate(this.total, delta);
  }
}

export function costInr(
  sttSeconds: number,
  translateChars: number,
  ttsChars: number,
  config: Pick<Config, 'sttInrPerMin' | 'translateInrPer1k' | 'ttsInrPer1k' | 'explainInrPer1MIn' | 'explainInrPer1MOut'>,
  llmInTokens = 0,
  llmOutTokens = 0,
): number {
  return (
    (sttSeconds / 60) * config.sttInrPerMin +
    (translateChars / 1000) * config.translateInrPer1k +
    (ttsChars / 1000) * config.ttsInrPer1k +
    (llmInTokens / 1_000_000) * config.explainInrPer1MIn +
    (llmOutTokens / 1_000_000) * config.explainInrPer1MOut
  );
}

/** A connection's running totals, as `UsageWriter` reads them at each write. */
export type UsageTotals = Omit<UsageRecord, 'inr'>;

/**
 * Writes a connection's usage as deltas since its last write, one write at a time so every delta is added once.
 * Shared by `/live` and `/explain`.
 */
export class UsageWriter {
  private written: UsageTotals = { sttSeconds: 0, translateChars: 0, ttsChars: 0, llmInTokens: 0, llmOutTokens: 0 };
  private chain: Promise<void> = Promise.resolve();
  /** Rupees of everything written (or being written) by this connection. */
  inr = 0;

  constructor(
    private readonly store: UsageStore,
    private readonly config: Config,
    private readonly now: () => Date,
  ) {}

  /**
   * Adds `totals - written` for `userId`; `after` runs once the add succeeded, `onError` when it failed. Returns the
   * write chain (it never rejects).
   */
  write(userId: string, totals: UsageTotals, after?: () => Promise<void>, onError?: () => void): Promise<void> {
    const delta: UsageRecord = {
      sttSeconds: totals.sttSeconds - this.written.sttSeconds,
      translateChars: totals.translateChars - this.written.translateChars,
      ttsChars: totals.ttsChars - this.written.ttsChars,
      llmInTokens: totals.llmInTokens - this.written.llmInTokens,
      llmOutTokens: totals.llmOutTokens - this.written.llmOutTokens,
      inr: 0,
    };
    delta.inr = costInr(
      delta.sttSeconds,
      delta.translateChars,
      delta.ttsChars,
      this.config,
      delta.llmInTokens,
      delta.llmOutTokens,
    );
    this.written = { ...totals };
    this.inr += delta.inr;
    const day = isoDay(this.now());
    this.chain = this.chain.then(async () => {
      try {
        await this.store.add(userId, day, delta);
        await after?.();
      } catch {
        onError?.();
      }
    });
    return this.chain;
  }
}

export type RefusalCode = 'quota' | 'budget_daily' | 'budget_total' | 'busy';
export type StartCheck = { ok: true; remainingSeconds: number } | { ok: false; code: RefusalCode };

export const isoDay = (d: Date): string => d.toISOString().slice(0, 10);

/** Applies per-user quota, overall budgets and the concurrency cap. */
export class Limits {
  private active = 0;

  constructor(
    readonly store: UsageStore,
    private readonly config: Config,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get activeCount(): number {
    return this.active;
  }

  /** On `ok` a concurrency slot is reserved; the caller must call `release()` exactly once. */
  async checkStart(userId: string): Promise<StartCheck> {
    if (this.active >= this.config.maxConcurrent) return { ok: false, code: 'busy' };
    this.active++;
    try {
      const refusal = await this.checkBudgets(userId);
      if (refusal.ok) return refusal;
      this.active--;
      return refusal;
    } catch (err) {
      this.active--;
      throw err;
    }
  }

  release(): void {
    if (this.active > 0) this.active--;
  }

  async remainingSeconds(userId: string): Promise<number> {
    const user = await this.store.getUser(userId);
    return Math.max(0, this.config.userFreeMinutes * 60 - user.sttSeconds);
  }

  /** Overall budget check (daily and lifetime). */
  async checkBudgets(userId?: string): Promise<StartCheck> {
    if (userId !== undefined) {
      const remaining = await this.remainingSeconds(userId);
      if (remaining <= 0) return { ok: false, code: 'quota' };
      const budget = await this.checkBudgets();
      return budget.ok ? { ok: true, remainingSeconds: remaining } : budget;
    }
    const day = await this.store.getDay(isoDay(this.now()));
    if (day.inr >= this.config.dailyBudgetInr) return { ok: false, code: 'budget_daily' };
    const total = await this.store.getTotal();
    if (total.inr >= this.config.totalBudgetInr) return { ok: false, code: 'budget_total' };
    return { ok: true, remainingSeconds: Infinity };
  }
}
