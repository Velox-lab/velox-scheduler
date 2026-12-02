import { ExecutionLogger } from '../../src/logger/ExecutionLogger';

describe('ExecutionLogger', () => {
  let logger: ExecutionLogger;

  beforeEach(() => {
    logger = new ExecutionLogger('silent');
  });

  describe('logSuccess', () => {
    it('records a success entry in execution history', () => {
      logger.logSuccess('s1', 'txhash_abc', 1000);
      const history = logger.getExecutionHistory('s1');

      expect(history).toHaveLength(1);
      expect(history[0].outcome).toBe('success');
      expect(history[0].txHash).toBe('txhash_abc');
      expect(history[0].timestamp).toBe(1000);
    });
  });

  describe('logFailure', () => {
    it('records a failure entry in execution history', () => {
      logger.logFailure('s1', new Error('submission failed'), 2000);
      const history = logger.getExecutionHistory('s1');

      expect(history).toHaveLength(1);
      expect(history[0].outcome).toBe('failed');
      expect(history[0].errorMessage).toBe('submission failed');
    });
  });

  describe('logRetry', () => {
    it('records a retry entry in execution history', () => {
      logger.logRetry('s1', 1, 3000);
      const history = logger.getExecutionHistory('s1');

      expect(history).toHaveLength(1);
      expect(history[0].outcome).toBe('retry');
      expect(history[0].attemptNumber).toBe(1);
    });
  });

  describe('getExecutionHistory', () => {
    it('returns empty array for unknown schedule', () => {
      expect(logger.getExecutionHistory('unknown')).toEqual([]);
    });

    it('accumulates multiple entries in order', () => {
      logger.logRetry('s1', 1, 1000);
      logger.logRetry('s1', 2, 2000);
      logger.logSuccess('s1', 'txhash', 3000);

      const history = logger.getExecutionHistory('s1');
      expect(history).toHaveLength(3);
      expect(history[0].outcome).toBe('retry');
      expect(history[1].outcome).toBe('retry');
      expect(history[2].outcome).toBe('success');
    });

    it('keeps history separate per schedule', () => {
      logger.logSuccess('s1', 'tx1', 1000);
      logger.logFailure('s2', new Error('err'), 2000);

      expect(logger.getExecutionHistory('s1')).toHaveLength(1);
      expect(logger.getExecutionHistory('s2')).toHaveLength(1);
    });
  });

  describe('history cap', () => {
    it('drops the oldest entries once the per-schedule cap is reached', () => {
      logger = new ExecutionLogger('silent', 3);

      logger.logRetry('s1', 1, 1000);
      logger.logRetry('s1', 2, 2000);
      logger.logRetry('s1', 3, 3000);
      logger.logSuccess('s1', 'txhash', 4000);

      const history = logger.getExecutionHistory('s1');
      expect(history).toHaveLength(3);
      expect(history.map((h) => h.timestamp)).toEqual([2000, 3000, 4000]);
    });

    it('keeps reporting a monotonically increasing attemptNumber for success/failure past the cap', () => {
      logger = new ExecutionLogger('silent', 2);

      logger.logFailure('s1', new Error('e1'), 1000);
      logger.logFailure('s1', new Error('e2'), 2000);
      logger.logSuccess('s1', 'txhash', 3000);

      const history = logger.getExecutionHistory('s1');
      expect(history.map((h) => h.attemptNumber)).toEqual([2, 3]);
    });
  });

  describe('logCycleError and logReadError', () => {
    it('do not add entries to payment execution history', () => {
      logger.logCycleError(new Error('rpc unavailable'), 1000);
      logger.logReadError('s1', new Error('contract not found'), 1000);

      expect(logger.getExecutionHistory('s1')).toEqual([]);
    });
  });
});
