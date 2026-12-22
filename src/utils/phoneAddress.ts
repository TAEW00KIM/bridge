export interface PhoneAddressHealth {
  remoteUrl?: string | null;
  remoteDnsUrl?: string | null;
  remoteListening?: boolean;
  remoteHttpsUrl?: string | null;
}

export interface PhoneAddress {
  /** The address to open on the phone: https when it is ready (push and Home Screen app need it), else http. */
  primary: string;
  secure: boolean;
  /** Other working addresses, for a phone that cannot use the primary one. */
  others: string[];
}

/**
 * Which address the phone should use. Nothing while remote access is off (`enabled` false or no listener), so a copied
 * address always works.
 */
export function phoneAddress(health: PhoneAddressHealth | null | undefined, enabled = true): PhoneAddress | null {
  if (!health || !enabled || !health.remoteListening) return null;
  const all = [health.remoteHttpsUrl, health.remoteDnsUrl, health.remoteUrl].filter(
    (u): u is string => typeof u === "string" && u.length > 0
  );
  if (all.length === 0) return null;
  const [primary, ...others] = all;
  return { primary, secure: primary.startsWith("https://"), others };
}
