/**
 * The CLI's name: its root command, its binary name, its release artifacts.
 * Default `vibevarium`; forks rebrand by setting `VIBEVARIUM_CLI_NAME`
 * (or legacy `TERRARIUM_CLI_NAME`) at build time (and in the release workflow).
 */
export const cliName = process.env.VIBEVARIUM_CLI_NAME ?? process.env.TERRARIUM_CLI_NAME ?? "vibevarium";
