/**
 * The networks Cloudflare's edge connects from, for PCC_OUTER_PROXY=cloudflare
 * (middleware/rate-limiter.ts).
 *
 * Source: https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6,
 * read on December 25, 2026. A network Cloudflare adds later and that is missing
 * here makes the visitors behind it share one count; it never lets a caller choose
 * the address it is counted by. Update this list from the same source.
 */
export const CLOUDFLARE_NETWORKS_READ_ON = "2026-12-25";

export const CLOUDFLARE_NETWORKS: readonly string[] = Object.freeze([
  // https://www.cloudflare.com/ips-v4
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  // https://www.cloudflare.com/ips-v6
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
]);
