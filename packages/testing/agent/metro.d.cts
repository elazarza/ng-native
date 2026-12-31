/**
 * Serves the agent bridge on the app's own Metro: commands from `ng-native-agent` to the app, and
 * Metro's recent output. Only for a development server; see metro.cjs.
 */
export function withAgentBridge<Config extends object>(
  config: Config,
  options?: {
    /** How long a command waits for the app's answer, in milliseconds. 30 seconds by default. */
    commandTimeout?: number;
  },
): Config;
