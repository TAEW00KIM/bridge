/** The address of another Mac's Bridge as the server keeps it (server/settings.ts, macUrl), or null. */
export function parseMacAddress(text: string): string | null {
  const m = text.trim().toLowerCase().match(/^(?:https:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net)(?::(\d{1,5}))?\/?$/);
  const port = Number(m?.[2] ?? 4174);
  return m && port > 0 && port < 65536 && port !== 443 ? `https://${m[1]}:${port}` : null;
}
