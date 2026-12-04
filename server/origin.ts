import type { Config } from "./config.js";

// Only deployment-controlled origins are allowed. Never trust a request's Host
// or X-Forwarded-Host to authorize login or CSRF-protected mutations.
export function isAllowedOrigin(
  c: Config,
  origin: string | undefined,
): boolean {
  return (
    origin !== undefined &&
    (origin === c.APP_ORIGIN || c.ADDITIONAL_ORIGINS.includes(origin))
  );
}
