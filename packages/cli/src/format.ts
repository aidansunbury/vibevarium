/**
 * Shared human-readable formatting helpers and `--json` flag for CLI output.
 */
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Output raw JSON"),
);

export const printJson = (value: unknown) => Console.log(JSON.stringify(value, null, 2));

export const truncate = (value: string, maxLength: number): string => {
  const singleLine = value.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxLength - 1))}…`;
};

export const formatTable = (
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
): string => {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => (row[index] ?? "").length)),
  );
  const renderRow = (cells: ReadonlyArray<string>) =>
    cells
      .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index] ?? 0)))
      .join("  ")
      .trimEnd();
  return [renderRow(headers), ...rows.map(renderRow)].join("\n");
};

export const formatKeyValues = (
  entries: ReadonlyArray<readonly [label: string, value: string | undefined]>,
): string => {
  const present = entries.filter((entry): entry is readonly [string, string] => entry[1] !== undefined && entry[1] !== "");
  if (present.length === 0) return "";
  const width = Math.max(...present.map(([label]) => label.length + 1));
  return present.map(([label, value]) => `${`${label}:`.padEnd(width)}  ${value}`).join("\n");
};

export const formatDuration = (ms: number): string => {
  const abs = Math.abs(ms);
  const seconds = Math.round(abs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  const days = Math.round(hours / 24);
  return `${days}d`;
};

export const formatExpiry = (expiresAtMs: number): string => {
  const iso = new Date(expiresAtMs).toISOString().replace(/\.\d{3}Z$/, "Z");
  const delta = expiresAtMs - Date.now();
  if (delta <= 0) return `expired (${iso}, ${formatDuration(delta)} ago)`;
  return `valid (expires ${iso}, in ${formatDuration(delta)})`;
};

export const formatTimestamp = (value: string | number | null | undefined): string => {
  if (value === null || value === undefined || value === "") return "-";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
};
