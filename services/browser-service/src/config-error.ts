/**
 * Shared configuration error type.
 *
 * It lives in its own module so that the database-only configuration loader
 * (used by the migration and seed CLIs) can report configuration failures
 * without importing the full API configuration schema.
 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}
