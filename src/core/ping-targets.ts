// Well-known public addresses that answer ping, for `ping` and `trace` when no target is given.
// All are anycast DNS resolvers run for public use, reachable from the US.

export interface KnownTarget {
  address: string;
  /** The service's name, shown after the address: "8.8.8.8 (Google)". */
  name: string;
  /** Who runs it. */
  operator: string;
}

export const PING_TARGETS: readonly KnownTarget[] = [
  { address: "8.8.8.8", name: "Google", operator: "Google" },
  { address: "8.8.4.4", name: "Google", operator: "Google" },
  { address: "1.1.1.1", name: "Cloudflare", operator: "Cloudflare" },
  { address: "1.0.0.1", name: "Cloudflare", operator: "Cloudflare" },
  { address: "208.67.222.222", name: "OpenDNS", operator: "Cisco" },
  { address: "208.67.220.220", name: "OpenDNS", operator: "Cisco" },
  { address: "4.2.2.1", name: "Level 3", operator: "Lumen" },
  { address: "4.2.2.2", name: "Level 3", operator: "Lumen" },
  { address: "9.9.9.9", name: "Quad9", operator: "Quad9" },
  { address: "149.112.112.112", name: "Quad9", operator: "Quad9" },
];

export interface ChosenTarget {
  target: string;
  /** The known service at that address; null when the address is not in PING_TARGETS. */
  target_name: string | null;
  target_operator: string | null;
  /** "given": the user named the target; "random": picked from PING_TARGETS. */
  target_source: "given" | "random";
}

/**
 * The target to test: `given` when set (named when it is a known address), otherwise one of
 * PING_TARGETS picked with `random` (a function returning [0, 1), as Math.random does).
 */
export function chooseTarget(given: string | undefined, random: () => number = Math.random): ChosenTarget {
  if (given !== undefined) {
    const known = PING_TARGETS.find((t) => t.address === given.trim());
    return { target: given, target_name: known?.name ?? null, target_operator: known?.operator ?? null, target_source: "given" };
  }
  const i = Math.min(PING_TARGETS.length - 1, Math.max(0, Math.floor(random() * PING_TARGETS.length)));
  const t = PING_TARGETS[i];
  return { target: t.address, target_name: t.name, target_operator: t.operator, target_source: "random" };
}

/** "8.8.8.8 (Google)", or the bare target when it is not a known address. */
export function describeTarget(t: ChosenTarget): string {
  return t.target_name ? `${t.target} (${t.target_name})` : t.target;
}
