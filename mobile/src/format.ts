// Sizes and speeds in decimal units (1 MB = 1,000,000 bytes), as Android's Files app shows them.
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1000) return `${n} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = n / 1000;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

export function formatSpeed(bps: number): string {
  return bps > 0 ? `${formatBytes(bps)}/s` : '';
}

export function formatEta(remaining: number, bps: number): string {
  if (!(bps > 0) || remaining <= 0) return '';
  const s = Math.ceil(remaining / bps);
  if (s < 60) return `${s} s left`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m} min left`;
  return `${Math.floor(m / 60)} h ${m % 60} min left`;
}

/** First and last characters of a SHA-256, enough to compare by eye with the PC. */
export function shortHash(hex: string | null): string {
  return hex ? `${hex.slice(0, 8)}…${hex.slice(-8)}` : '';
}
