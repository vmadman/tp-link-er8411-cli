// IPv4 address and mask parsing for command arguments.
import { UsageError } from "./errors.ts";

export function ipToInt(ip: string): number | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return undefined;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

export function intToIp(n: number): string {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** Parses one IPv4 address; `flag` names the option in the error. */
export function parseIp(text: string, flag: string): string {
  const n = ipToInt(text);
  if (n === undefined) throw new UsageError(`${flag} needs an IPv4 address like 192.168.0.1; got "${text}"`);
  return intToIp(n);
}

export function prefixToMask(prefix: number): string {
  return intToIp(prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0);
}

/** Parses a subnet mask given as 255.255.255.0, 24 or /24. */
export function parseMask(text: string, flag: string): string {
  const t = text.trim().replace(/^\//, "");
  if (/^\d{1,2}$/.test(t)) {
    const p = Number(t);
    if (p > 32) throw new UsageError(`${flag}: a prefix length is 0 to 32; got "${text}"`);
    return prefixToMask(p);
  }
  const n = ipToInt(t);
  if (n === undefined || !/^1*0*$/.test(n.toString(2).padStart(32, "0"))) {
    throw new UsageError(`${flag} needs a subnet mask like 255.255.255.0 or 24; got "${text}"`);
  }
  return intToIp(n);
}

/** The network address of ip/mask (what the web interface stores as a route's destination). */
export function networkOf(ip: string, mask: string): string {
  return intToIp(((ipToInt(ip) ?? 0) & (ipToInt(mask) ?? 0)) >>> 0);
}
