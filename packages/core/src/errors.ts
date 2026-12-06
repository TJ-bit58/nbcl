/** Exit code contract: 0 success, 1 runtime/I-O error, 2 argument or schema error, 3 doctor/eval gate failed. */
export const EXIT_OK = 0;
export const EXIT_RUNTIME = 1;
export const EXIT_USAGE = 2;
export const EXIT_CHECK_FAILED = 3;

export class NbclError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number = EXIT_RUNTIME,
  ) {
    super(message);
    this.name = 'NbclError';
  }
}

/** Invalid CLI argument or invalid YAML/Frontmatter/schema content (exit code 2). */
export class ConfigError extends NbclError {
  constructor(message: string) {
    super(message, EXIT_USAGE);
    this.name = 'ConfigError';
  }
}
