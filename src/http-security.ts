export function isAllowedOrigin(origin: string | undefined, trustedOrigins: readonly string[] = []): boolean {
  if (origin === undefined) return true;
  try {
    const url = new URL(origin);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin) return false;
    return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || trustedOrigins.includes(origin);
  } catch {
    return false;
  }
}