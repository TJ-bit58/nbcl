export interface BackoffOptions {
  baseDelayMs: number;
  factor: number;
  maxDelayMs: number;
}

export interface RetryOptions extends BackoffOptions {
  maxAttempts: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RetryableError extends Error {
  retryable?: boolean;
  code?: string;
}
