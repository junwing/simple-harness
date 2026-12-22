export interface HarnessErrorOptions {
  code: string;
  cause?: unknown;
}

/** 框架内预期错误的基类。 */
export class HarnessError extends Error {
  readonly code: string;

  constructor(message: string, options: HarnessErrorOptions) {
    super(message, { cause: options.cause });
    this.name = 'HarnessError';
    this.code = options.code;
  }
}

export interface ProviderErrorOptions {
  code?: string;
  status?: number;
  cause?: unknown;
}

/** Provider 层错误（HTTP、流解析等）。 */
export class ProviderError extends HarnessError {
  readonly status?: number;

  constructor(message: string, options: ProviderErrorOptions = {}) {
    super(message, { code: options.code ?? 'PROVIDER_ERROR', cause: options.cause });
    this.name = 'ProviderError';
    this.status = options.status;
  }
}
