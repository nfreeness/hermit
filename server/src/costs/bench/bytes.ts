/** Parse a human byte size (`32MB`, `10 GB`, `1.5TB`) for benchmark flags. */
const KB = 1024;
const MB = KB * 1024;
const GB = MB * 1024;
const TB = GB * 1024;

const UNITS: Record<string, number> = { B: 1, KB, MB, GB, TB };

export function parseBytes(input: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)?$/i.exec(input.trim());
  if (!match) throw new Error(`invalid byte size: ${input}`);
  const amount = Number(match[1]);
  const unit = (match[2] ?? 'B').toUpperCase();
  const factor = UNITS[unit];
  if (factor === undefined) throw new Error(`invalid byte size: ${input}`);
  return Math.round(amount * factor);
}

export function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(2)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  if (bytes >= KB) return `${(bytes / KB).toFixed(1)} KB`;
  return `${bytes} B`;
}
