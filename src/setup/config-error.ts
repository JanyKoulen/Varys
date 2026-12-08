/**
 * A problem in config.json that the user can fix. Its own file so the command line can tell it
 * apart without loading config.json's schema, which brings in every kind of device and agent.
 */
export class ConfigError extends Error {
  override name = "ConfigError";
}
