export const STARTUP_STAGES = [
  'postgres.migrations.initialize',
  'postgres.migrations.apply',
  'postgres.pool.connect',
  'postgres.transaction.begin',
  'postgres.advisory-lock.acquire',
  'postgres.migration.001_round5_postgres.sql',
  'postgres.migration.002_backend_rpc_quota.sql',
  'postgres.migration.003_auth_challenges.sql',
  'postgres.transaction.commit',
  'http.listener.start',
] as const;

export type StartupStage = typeof STARTUP_STAGES[number];
export type StartupStageEvent =
  | { event: 'backend startup stage started'; stage: StartupStage }
  | { event: 'backend startup stage completed'; stage: StartupStage; elapsedMs: number };
export type StartupStageRunner = <T>(
  stage: StartupStage,
  operation: () => Promise<T>,
) => Promise<T>;
export type StartupStageLogger = (event: StartupStageEvent) => void;
export type StartupErrorCategory =
  | 'connection-timeout'
  | 'connection-error'
  | 'database-error'
  | 'migration-initialization-error'
  | 'statement-timeout'
  | 'tls-error'
  | 'listener-error'
  | 'listener-address-in-use'
  | 'startup-error';

const SAFE_ERROR_CODES = new Set([
  '08000', '08001', '08003', '08004', '08006', '08007', '08P01',
  '28P01', '3D000', '42501', '42P01', '42703', '23505', '57014',
  '57P01', '57P02', '57P03',
  'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET',
  'ECONNABORTED', 'EPIPE', 'EADDRINUSE', 'EACCES', 'ERR_SOCKET_BAD_PORT',
  'ERR_SERVER_ALREADY_LISTEN',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_CERTIFICATE_VERIFY_FAILED', 'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
]);
const TLS_ERROR_CODES = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_CERTIFICATE_VERIFY_FAILED', 'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
]);
const SAFE_ERROR_NAMES = new Set([
  'Error', 'DatabaseError', 'TimeoutError', 'TypeError', 'RangeError',
  'SyntaxError', 'AggregateError',
]);

export class StartupStageError extends Error {
  constructor(
    readonly stage: StartupStage,
    readonly elapsedMs: number,
    readonly failure: unknown,
  ) {
    super('backend startup stage failed');
    this.name = 'StartupStageError';
  }
}

export function createStartupStageRunner(
  logger: StartupStageLogger = logStartupStageEvent,
): StartupStageRunner {
  return async <T>(stage: StartupStage, operation: () => Promise<T>): Promise<T> => {
    const startedAt = Date.now();
    logger({ event: 'backend startup stage started', stage });
    try {
      const result = await operation();
      logger({
        event: 'backend startup stage completed',
        stage,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      });
      return result;
    } catch (error) {
      if (error instanceof StartupStageError) throw error;
      throw new StartupStageError(
        stage,
        Math.max(0, Date.now() - startedAt),
        error,
      );
    }
  };
}

export const runStartupStage = createStartupStageRunner();

export function formatStartupFailureDiagnostic(error: unknown): {
  stage: StartupStage | 'startup.unknown';
  elapsedMs: number | null;
  category: StartupErrorCategory;
  errorName: string;
  errorCodes: Array<{ depth: number; code: string }>;
} {
  const stageError = error instanceof StartupStageError ? error : null;
  const failure = stageError ? stageError.failure : error;
  const chain = getErrorChain(failure);
  const codes = chain.flatMap(({ value, depth }) => {
    const code = readProperty(value, 'code');
    return typeof code === 'string' && SAFE_ERROR_CODES.has(code)
      ? [{ depth, code }]
      : [];
  });
  const codeValues = new Set(codes.map(({ code }) => code));
  const messages = chain
    .map(({ value }) => readProperty(value, 'message'))
    .filter((message): message is string => typeof message === 'string');
  const hasTimeoutMessage = messages.some((message) =>
    /(?:connection|connect).{0,40}timeout|timeout.{0,40}(?:connection|connect)|timeout expired/i.test(message),
  );
  const names = chain.map(({ value }) => readProperty(value, 'name'));
  const isTimeout = hasTimeoutMessage
    || codeValues.has('ETIMEDOUT')
    || names.includes('TimeoutError');
  const isTlsFailure = [...TLS_ERROR_CODES].some((code) => codeValues.has(code));
  const category = classifyStartupError(
    stageError?.stage,
    codeValues,
    isTimeout,
    isTlsFailure,
  );
  const topName = readProperty(chain[0]?.value, 'name');
  const errorName = typeof topName === 'string' && SAFE_ERROR_NAMES.has(topName)
    ? topName
    : chain.length ? 'Error' : 'UnknownError';

  return {
    stage: stageError?.stage ?? 'startup.unknown',
    elapsedMs: stageError?.elapsedMs ?? null,
    category,
    errorName,
    errorCodes: codes,
  };
}

function classifyStartupError(
  stage: StartupStage | undefined,
  codes: Set<string>,
  isTimeout: boolean,
  isTlsFailure: boolean,
): StartupErrorCategory {
  if (stage === 'http.listener.start') {
    return codes.has('EADDRINUSE') ? 'listener-address-in-use' : 'listener-error';
  }
  if (isTlsFailure) return 'tls-error';
  if (codes.has('57014')) return 'statement-timeout';
  if (stage === 'postgres.pool.connect') {
    return isTimeout ? 'connection-timeout' : 'connection-error';
  }
  if (stage === 'postgres.migrations.initialize') return 'migration-initialization-error';
  if (stage?.startsWith('postgres.')) return 'database-error';
  return 'startup-error';
}

export function logStartupFailure(error: unknown): void {
  console.error('backend startup failed', formatStartupFailureDiagnostic(error));
}

function logStartupStageEvent(event: StartupStageEvent): void {
  console.info(event.event, {
    stage: event.stage,
    ...('elapsedMs' in event ? { elapsedMs: event.elapsedMs } : {}),
  });
}

function getErrorChain(error: unknown): Array<{ value: unknown; depth: number }> {
  const chain: Array<{ value: unknown; depth: number }> = [];
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < 4 && current != null && !seen.has(current); depth += 1) {
    seen.add(current);
    chain.push({ value: current, depth });
    current = readProperty(current, 'cause');
  }
  return chain;
}

function readProperty(value: unknown, property: string): unknown {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    return undefined;
  }
  try {
    return Reflect.get(value, property);
  } catch {
    return undefined;
  }
}
