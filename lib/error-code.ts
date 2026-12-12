export function safeErrorCode(error: unknown): string {
  const entry = error && typeof error === "object" ? error as {code?:unknown;errorCode?:unknown;message?:unknown} : {};
  const code = typeof entry.errorCode === "string" ? entry.errorCode : entry.code;
  const known: Record<string,string> = {P1000:"DATABASE_AUTH_FAILED",P1001:"DATABASE_UNREACHABLE",P1002:"DATABASE_TIMEOUT",P1011:"DATABASE_TLS_ERROR",P1017:"DATABASE_CONNECTION_CLOSED",P2024:"DATABASE_POOL_TIMEOUT"};
  if(typeof code === "string" && known[code]) return known[code];
  if(code === "MARELVI_STOCK_SOURCE_REQUIRED" || code === "MARELVI_STOCK_SOURCE_INVALID") return code;
  if(typeof code === "string" && ["MARELVI_FEED_INVALID_AMOUNT","MARELVI_FEED_UNKNOWN_AVAILABILITY","MARELVI_FEED_MISSING_SKU","MARELVI_FEED_INVALID_STRUCTURE","MARELVI_FEED_DUPLICATE_SKU","MARELVI_FEED_NO_VALID_PRODUCTS"].includes(code)) return code;
  const raw = typeof entry.message === "string" ? entry.message : "INTERNAL_ERROR";
  return /^[A-Z0-9_]+$/.test(raw) ? raw : "INTERNAL_ERROR";
}
