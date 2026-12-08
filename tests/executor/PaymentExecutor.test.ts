import * as StellarSdk from '@stellar/stellar-sdk';
import { PaymentExecutor, SubmissionServer } from '../../src/executor/PaymentExecutor';
import { Schedule } from '../../src/types';

const SCHEDULE_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const operator = StellarSdk.Keypair.random();

function makeSchedule(): Schedule {
  return {
    scheduleId: SCHEDULE_ID,
    scheduleType: 'recurring',
    sender: 'G_SENDER',
    recipient: 'G_RECIPIENT',
    token: 'C_TOKEN',
    amount: 100n,
    nextPaymentTime: 1000,
    status: 'active',
  };
}

function makeServer(overrides: Partial<Record<keyof SubmissionServer, jest.Mock>> = {}) {
  const server = {
    getAccount: jest.fn(async (id: string) => new StellarSdk.Account(id, '1')),
    prepareTransaction: jest.fn(async (tx: StellarSdk.Transaction) => tx),
    sendTransaction: jest.fn(async () => ({ status: 'PENDING', hash: 'tx_hash' })),
    pollTransaction: jest.fn(async () => ({ status: 'SUCCESS' })),
    ...overrides,
  };
  return server;
}

function makeExecutor(server: ReturnType<typeof makeServer>) {
  return new PaymentExecutor(
    server as unknown as SubmissionServer,
    StellarSdk.Networks.TESTNET
  );
}

async function buildSigned(executor: PaymentExecutor) {
  const tx = await executor.buildTransaction(makeSchedule(), operator);
  return executor.signTransaction(tx, operator);
}

describe('PaymentExecutor', () => {
  describe('buildTransaction', () => {
    it('loads the operator account and prepares a single contract invocation', async () => {
      const server = makeServer();
      const tx = await makeExecutor(server).buildTransaction(makeSchedule(), operator);

      expect(server.getAccount).toHaveBeenCalledWith(operator.publicKey());
      expect(server.prepareTransaction).toHaveBeenCalledTimes(1);
      expect(tx.source).toBe(operator.publicKey());
      expect(tx.operations).toHaveLength(1);
      expect(tx.operations[0].type).toBe('invokeHostFunction');
    });

    it('propagates a simulation failure from prepareTransaction', async () => {
      const server = makeServer({
        prepareTransaction: jest.fn().mockRejectedValue(new Error('HostError: Error(Contract, #6)')),
      });
      await expect(
        makeExecutor(server).buildTransaction(makeSchedule(), operator)
      ).rejects.toThrow('Error(Contract, #6)');
    });
  });

  describe('signTransaction', () => {
    it('adds the operator signature', async () => {
      const executor = makeExecutor(makeServer());
      const signed = await buildSigned(executor);
      expect(signed.signatures).toHaveLength(1);
    });
  });

  describe('submitTransaction', () => {
    it('returns a successful result once the transaction succeeds', async () => {
      const server = makeServer();
      const executor = makeExecutor(server);

      const result = await executor.submitTransaction(await buildSigned(executor));

      expect(result).toEqual({ hash: 'tx_hash', successful: true });
      expect(server.pollTransaction).toHaveBeenCalledWith('tx_hash', expect.any(Object));
    });

    it('returns an unsuccessful result when the transaction fails on-chain', async () => {
      const server = makeServer({ pollTransaction: jest.fn(async () => ({ status: 'FAILED' })) });
      const executor = makeExecutor(server);

      const result = await executor.submitTransaction(await buildSigned(executor));

      expect(result).toEqual({ hash: 'tx_hash', successful: false });
    });

    it('throws a retryable error when the network rejects the sequence number', async () => {
      const server = makeServer({
        sendTransaction: jest.fn(async () => ({
          status: 'ERROR',
          hash: 'tx_hash',
          errorResult: { result: { type: 'txBadSeq' } },
        })),
      });
      const executor = makeExecutor(server);

      const err = await executor
        .submitTransaction(await buildSigned(executor))
        .catch((e: Error) => e);

      expect((err as Error).message).toBe('transaction rejected: txBadSeq');
      expect(executor.classifyError(err)).toMatchObject({
        code: 'SEQUENCE_MISMATCH',
        retryable: true,
      });
    });

    it('falls back to "unknown" when an ERROR status has no errorResult', async () => {
      const server = makeServer({
        sendTransaction: jest.fn(async () => ({
          status: 'ERROR',
          hash: 'tx_hash',
        })),
      });
      const executor = makeExecutor(server);

      const err = await executor
        .submitTransaction(await buildSigned(executor))
        .catch((e: Error) => e);

      expect((err as Error).message).toBe('transaction rejected: unknown');
    });

    it('throws a retryable error when asked to try again later', async () => {
      const server = makeServer({
        sendTransaction: jest.fn(async () => ({ status: 'TRY_AGAIN_LATER', hash: 'tx_hash' })),
      });
      const executor = makeExecutor(server);

      const err = await executor
        .submitTransaction(await buildSigned(executor))
        .catch((e: Error) => e);

      expect(executor.classifyError(err)).toMatchObject({ code: 'RATE_LIMIT', retryable: true });
    });

    it('throws a retryable timeout when the transaction is never found', async () => {
      const server = makeServer({
        pollTransaction: jest.fn(async () => ({ status: 'NOT_FOUND' })),
      });
      const executor = makeExecutor(server);

      const err = await executor
        .submitTransaction(await buildSigned(executor))
        .catch((e: Error) => e);

      expect((err as Error).message).toContain('timeout waiting for transaction tx_hash');
      expect(executor.classifyError(err)).toMatchObject({
        code: 'NETWORK_ERROR',
        retryable: true,
      });
    });
  });

  describe('handleSubmissionResult', () => {
    const executor = makeExecutor(makeServer());

    it('maps a successful result to success', () => {
      expect(executor.handleSubmissionResult({ hash: 'h', successful: true })).toBe('success');
    });

    it('maps an unsuccessful result to failed', () => {
      expect(executor.handleSubmissionResult({ hash: 'h', successful: false })).toBe('failed');
    });
  });

  describe('classifyError', () => {
    const executor = makeExecutor(makeServer());

    it('treats RecurringPayment error #6 as non-retryable NOT_DUE', () => {
      expect(
        executor.classifyError(new Error('HostError: Error(Contract, #6)'))
      ).toMatchObject({ code: 'NOT_DUE', retryable: false });
    });

    it('treats RecurringPayment error #5 as non-retryable SCHEDULE_INACTIVE', () => {
      expect(
        executor.classifyError(new Error('HostError: Error(Contract, #5)'))
      ).toMatchObject({ code: 'SCHEDULE_INACTIVE', retryable: false });
    });

    it('treats RecurringPayment error #7 as non-retryable ARITHMETIC_OVERFLOW', () => {
      expect(
        executor.classifyError(new Error('HostError: Error(Contract, #7)'))
      ).toMatchObject({ code: 'ARITHMETIC_OVERFLOW', retryable: false });
    });

    it('falls through to substring matching for an unmapped contract error code', () => {
      expect(
        executor.classifyError(new Error('Error(Contract, #9): allowance is not enough'))
      ).toMatchObject({ code: 'INSUFFICIENT_FUNDS', retryable: false });
    });

    it('classifies a timeout as a retryable NETWORK_ERROR', () => {
      expect(
        executor.classifyError(new Error('request timeout contacting RPC server'))
      ).toMatchObject({ code: 'NETWORK_ERROR', retryable: true });
    });

    it('classifies a network failure as a retryable NETWORK_ERROR', () => {
      expect(
        executor.classifyError(new Error('network error: connection reset'))
      ).toMatchObject({ code: 'NETWORK_ERROR', retryable: true });
    });

    it('classifies a 429 response as a retryable RATE_LIMIT', () => {
      expect(
        executor.classifyError(new Error('request failed with status 429'))
      ).toMatchObject({ code: 'RATE_LIMIT', retryable: true });
    });

    it('classifies a "rate limit" message as a retryable RATE_LIMIT', () => {
      expect(
        executor.classifyError(new Error('rate limit exceeded, try again later'))
      ).toMatchObject({ code: 'RATE_LIMIT', retryable: true });
    });

    it('classifies a bad sequence number as a retryable SEQUENCE_MISMATCH', () => {
      expect(
        executor.classifyError(new Error('transaction rejected: txBadSeq'))
      ).toMatchObject({ code: 'SEQUENCE_MISMATCH', retryable: true });
    });

    it('classifies an "insufficient" message with no contract error as a non-retryable INSUFFICIENT_FUNDS', () => {
      expect(
        executor.classifyError(new Error('insufficient balance to cover the payment'))
      ).toMatchObject({ code: 'INSUFFICIENT_FUNDS', retryable: false });
    });

    it('treats an unmapped contract error with no recognisable substring as unknown', () => {
      expect(
        executor.classifyError(new Error('Error(Contract, #9)'))
      ).toMatchObject({ code: 'UNKNOWN_ERROR', retryable: false });
    });

    it('treats an unrecognised error as non-retryable', () => {
      expect(executor.classifyError('boom')).toMatchObject({
        code: 'UNKNOWN_ERROR',
        message: 'boom',
        retryable: false,
      });
    });
  });
});
