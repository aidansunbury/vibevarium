/**
 * Reserved app names: built-in CLI commands and the platform's own `control`
 * surface (control_* MCP tools, the `control` CLI subtree). A fleet app with
 * any of these names would collide with top-level CLI commands, so scaffold,
 * provision, and app-registration routes reject them.
 */
export const RESERVED_APP_NAME = "control";

export const RESERVED_APP_NAMES = new Set([
  RESERVED_APP_NAME,
  "login",
  "logout",
  "whoami",
  "apps",
  "tools",
  "connections",
  "sync",
  "upgrade",
]);

export const isReservedAppName = (name: string) => RESERVED_APP_NAMES.has(name);
