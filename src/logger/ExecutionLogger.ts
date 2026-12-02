import winston from 'winston';
import { ExecutionRecord } from '../types';

/**
 * ExecutionLogger — structured audit logger for all payment execution events.
 *
 * Every payment attempt (success, failure, retry) is recorded with
 * enough context to reconstruct exactly what happened and when.
 */
export class ExecutionLogger {
  private logger: winston.Logger;
  private history: Map<string, ExecutionRecord[]> = new Map();
  private entryCount: Map<string, number> = new Map();
  private readonly maxHistoryPerSchedule: number;

  /**
   * @param maxHistoryPerSchedule Oldest entries beyond this count are
   * dropped from getExecutionHistory. Without a cap, a schedule that runs
   * for months/years accumulates history forever since the scheduler never
   * restarts the map — this bounds the daemon's memory use. attemptNumber
   * is tracked separately so trimming never changes what it reports.
   */
  constructor(logLevel: string = 'info', maxHistoryPerSchedule: number = 100) {
    this.maxHistoryPerSchedule = maxHistoryPerSchedule;
    this.logger = winston.createLogger({
      level: logLevel,
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json()
      ),
      transports: [new winston.transports.Console()],
    });
  }

  /** Log a successful payment execution. */
  logSuccess(scheduleId: string, txHash: string, timestamp: number): void {
    const record: ExecutionRecord = {
      scheduleId,
      outcome: 'success',
      txHash,
      attemptNumber: this.nextAttemptNumber(scheduleId),
      timestamp,
    };

    this.logger.info({
      event: 'payment_success',
      scheduleId,
      txHash,
      timestamp,
    });

    this.appendToHistory(scheduleId, record);
  }

  /** Log a failed payment execution. */
  logFailure(scheduleId: string, error: Error, timestamp: number): void {
    const record: ExecutionRecord = {
      scheduleId,
      outcome: 'failed',
      errorMessage: error.message,
      attemptNumber: this.nextAttemptNumber(scheduleId),
      timestamp,
    };

    this.logger.error({
      event: 'payment_failed',
      scheduleId,
      error: error.message,
      timestamp,
    });

    this.appendToHistory(scheduleId, record);
  }

  /** Log a payment retry attempt. */
  logRetry(scheduleId: string, attemptNumber: number, timestamp: number): void {
    const record: ExecutionRecord = {
      scheduleId,
      outcome: 'retry',
      attemptNumber,
      timestamp,
    };

    this.logger.warn({
      event: 'payment_retry',
      scheduleId,
      attemptNumber,
      timestamp,
    });

    this.appendToHistory(scheduleId, record);
  }

  /** Log a polling cycle that failed before any payment could be attempted. */
  logCycleError(error: Error, timestamp: number): void {
    this.logger.error({
      event: 'cycle_failed',
      error: error.message,
      timestamp,
    });
  }

  /** Log a schedule whose on-chain state could not be read. */
  logReadError(scheduleId: string, error: Error, timestamp: number): void {
    this.logger.warn({
      event: 'schedule_read_failed',
      scheduleId,
      error: error.message,
      timestamp,
    });
  }

  /** Log that ledger time could not be fetched and the local clock was used instead. */
  logLedgerTimeFallback(error: Error, fallbackTimestamp: number): void {
    this.logger.warn({
      event: 'ledger_time_fallback',
      error: error.message,
      fallbackTimestamp,
    });
  }

  /** Log a schedule skipped because the sender's allowance or balance can't cover it. */
  logUnderfunded(
    scheduleId: string,
    required: bigint,
    allowance: bigint,
    balance: bigint,
    timestamp: number
  ): void {
    this.logger.warn({
      event: 'schedule_underfunded',
      scheduleId,
      required: required.toString(),
      allowance: allowance.toString(),
      balance: balance.toString(),
      timestamp,
    });
  }

  /** Return the full execution history for a given schedule. */
  getExecutionHistory(scheduleId: string): ExecutionRecord[] {
    return this.history.get(scheduleId) ?? [];
  }

  // ── Private helpers ─────────────────────────────────────────────────────────

  private appendToHistory(scheduleId: string, record: ExecutionRecord): void {
    const existing = this.history.get(scheduleId) ?? [];
    const trimmed = [...existing, record].slice(-this.maxHistoryPerSchedule);
    this.history.set(scheduleId, trimmed);
    this.entryCount.set(scheduleId, (this.entryCount.get(scheduleId) ?? 0) + 1);
  }

  /** Entries logged so far for a schedule, including ones trimmed from history. */
  private nextAttemptNumber(scheduleId: string): number {
    return (this.entryCount.get(scheduleId) ?? 0) + 1;
  }
}
