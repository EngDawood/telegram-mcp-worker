/**
 * Signed upload tickets: let an agent upload a local file with plain curl
 * without ever seeing MCP_AUTH_TOKEN.
 *
 * The ticket fixes the destination chat, the file field and the caption, and
 * expires quickly. It is signed (HMAC-SHA256) with MCP_AUTH_TOKEN, so nothing
 * is stored; it can be reused until it expires, but only for that same chat.
 */

export interface UploadTicket {
  /** File field name the upload must use (document, photo, ...). */
  field: string;
  /** Bot API params fixed when the ticket was issued (chat_id, caption, ...). */
  params: Record<string, unknown>;
  /** Expiry, epoch milliseconds. */
  exp: number;
}

export const UPLOAD_TICKET_TTL_SECONDS = 900;

const encoder = new TextEncoder();

function hmacKey(secret: string) {
  // Prefixed so a ticket signature can never double as any other use of the secret.
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(`upload-ticket:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export async function signUploadTicket(ticket: UploadTicket, secret: string): Promise<string> {
  const payload = Buffer.from(JSON.stringify(ticket), "utf8").toString("base64url");
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(payload));
  return `${payload}.${Buffer.from(signature).toString("base64url")}`;
}

/** Returns the ticket, or null when it is malformed, forged or expired. */
export async function verifyUploadTicket(raw: string, secret: string): Promise<UploadTicket | null> {
  const [payload, signature, extra] = raw.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    Buffer.from(signature, "base64url"),
    encoder.encode(payload)
  );
  if (!valid) return null;
  const ticket = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as UploadTicket;
  return Date.now() < ticket.exp ? ticket : null;
}
