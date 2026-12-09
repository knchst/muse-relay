import { z } from "zod";
import { APIError } from "./store";

export const MAX_BODY_BYTES = 32 * 1024;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const id = z.string().regex(idPattern).max(128);
const token = id;
const timestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

function validTimestamp(value: string): boolean {
  const match = timestampPattern.exec(value);
  if (!match) return false;
  const [, ys, ms, ds, hs, mins, secs, zone] = match;
  const [year, month, day, hour, minute, second] = [ys, ms, ds, hs, mins, secs].map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1] || hour > 23 || minute > 59 || second > 59) return false;
  if (zone !== "Z" && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4)) > 59)) return false;
  return Number.isFinite(Date.parse(value));
}

const expiresAt = z.string().max(40).regex(timestampPattern).refine(validTimestamp, "Invalid timezone-aware timestamp.");

export const requestSchemas = {
  Empty: z.strictObject({}),
  InvitationInput: z.strictObject({ operation_id: id, recipient_id: id, expires_at: expiresAt }),
  SendInput: z.strictObject({
    operation_id: id.describe("Persist before the first attempt; reuse this ID and the exact payload for retries."),
    recipient_id: id,
    thread_id: id,
    in_reply_to: id.nullable(),
    kind: z.enum(["request", "response", "notice"]),
    reply_required: z.boolean(),
    body: z.record(z.string(), z.unknown()),
    expires_at: expiresAt,
    processing_lease_token: token.optional().describe("Required for a new message with in_reply_to. Use the current processing lease, never message body."),
  }),
  ClaimInput: z.strictObject({ worker_id: id, lease_seconds: z.number().int().min(1).max(600).default(120) }),
  RenewInput: z.strictObject({ lease_token: token, lease_seconds: z.number().int().min(1).max(600) }),
  CompleteInput: z.strictObject({ lease_token: token, outcome: z.enum(["done", "waiting_user", "rejected"]) }),
} as const;

type RecordValue = Record<string, unknown>;
export interface RelayStore {
  authenticate(token: string): Promise<string>;
  me(actor: string): Promise<unknown>;
  invite(actor: string, data: unknown): Promise<{ status: number; body: unknown }>;
  invitations(actor: string): Promise<unknown>;
  acceptInvite(actor: string, invitationId: string): Promise<unknown>;
  revokePeer(actor: string, peerId: string): Promise<unknown>;
  revokeToken(rawToken: string): Promise<unknown>;
  send(actor: string, data: unknown): Promise<{ status: number; body: unknown }>;
  getMessage(actor: string, messageId: string): Promise<unknown>;
  status(actor: string): Promise<unknown>;
  claim(actor: string, data: unknown): Promise<unknown>;
  renew(actor: string, messageId: string, data: unknown): Promise<unknown>;
  complete(actor: string, messageId: string, data: unknown): Promise<unknown>;
  resume(actor: string, messageId: string, data: unknown): Promise<unknown>;
  waiting(actor: string): Promise<unknown>;
  audit(actor: string): Promise<unknown>;
}
export type StoreFactory = () => RelayStore | Promise<RelayStore>;

export function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

function errorResponse(status: number, code: string, message: string): Response {
  const response = jsonResponse({ error: { code, message } }, status);
  if (status === 401) response.headers.set("WWW-Authenticate", "Bearer");
  if (status === 405) response.headers.set("Allow", "GET, POST");
  return response;
}

function bearer(request: Request): string {
  // Fetch combines duplicate headers with a comma, which this grammar rejects.
  const value = request.headers.get("authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9._~+/-]+={0,2})$/i.exec(value);
  if (!match || match[1].length < 32 || match[1].length > 512) {
    throw new APIError(401, "unauthorized", "One valid Bearer authorization header is required.");
  }
  return match[1];
}

async function limitedBytes(request: Request): Promise<Uint8Array> {
  const length = request.headers.get("content-length");
  if (length !== null && !/^\d{1,10}$/.test(length)) throw new APIError(400, "invalid_length", "Content-Length is invalid.");
  if (length !== null && Number(length) > MAX_BODY_BYTES) {
    await request.body?.cancel().catch(() => undefined);
    throw new APIError(413, "request_too_large", "Request body exceeds 32 KiB.");
  }
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) {
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.byteLength;
        if (size > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new APIError(413, "request_too_large", "Request body exceeds 32 KiB.");
        }
        chunks.push(item.value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  if (length !== null && Number(length) !== size) throw new APIError(400, "invalid_length", "Body length does not match Content-Length.");
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}

function parseObject(bytes: Uint8Array): RecordValue {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new APIError(400, "invalid_json", "A valid UTF-8 JSON object is required.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new APIError(422, "validation_error", "Request must be a JSON object.");
  const remaining: unknown[] = [value];
  while (remaining.length) {
    const item = remaining.pop();
    if (typeof item === "number" && !Number.isFinite(item)) throw new APIError(400, "invalid_json", "Non-finite JSON numbers are not accepted.");
    if (item && typeof item === "object") remaining.push(...Object.values(item));
  }
  return value as RecordValue;
}

function validated(name: keyof typeof requestSchemas, value: RecordValue): RecordValue {
  const result = requestSchemas[name].safeParse(value);
  if (!result.success) throw new APIError(422, "validation_error", "Request does not match the documented schema.");
  return result.data;
}

export async function handleRequest(request: Request, getStore: StoreFactory): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (url.search) throw new APIError(400, "invalid_query", "These endpoints do not accept query parameters.");
    if (!url.pathname.startsWith("/v1/")) throw new APIError(404, "not_found", "Endpoint not found.");
    if (request.method !== "GET" && request.method !== "POST") throw new APIError(405, "method_not_allowed", "Only the documented HTTP methods are supported.");
    const rawToken = bearer(request);
    const bytes = await limitedBytes(request);
    let data: RecordValue = {};
    if (request.method === "POST") {
      if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        throw new APIError(415, "unsupported_media_type", "Content-Type must be application/json.");
      }
      data = parseObject(bytes);
    } else if (bytes.length) {
      throw new APIError(400, "unexpected_body", "GET endpoints do not accept a request body.");
    }
    const store = await getStore();
    const actor = await store.authenticate(rawToken);
    const path = url.pathname;
    if (request.method === "GET") {
      if (path === "/v1/me") return jsonResponse(await store.me(actor));
      if (path === "/v1/pairing/invitations") return jsonResponse(await store.invitations(actor));
      if (path === "/v1/inbox/status") return jsonResponse(await store.status(actor));
      if (path === "/v1/inbox/waiting") return jsonResponse(await store.waiting(actor));
      if (path === "/v1/audit") return jsonResponse(await store.audit(actor));
      const message = /^\/v1\/messages\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$/.exec(path);
      if (message) return jsonResponse(await store.getMessage(actor, message[1]));
    } else {
      if (path === "/v1/pairing/invitations") {
        const result = await store.invite(actor, validated("InvitationInput", data));
        return jsonResponse(result.body, result.status);
      }
      if (path === "/v1/messages") {
        const result = await store.send(actor, validated("SendInput", data));
        return jsonResponse(result.body, result.status);
      }
      if (path === "/v1/inbox/claim") return jsonResponse(await store.claim(actor, validated("ClaimInput", data)));
      if (path === "/v1/me/revoke-token") {
        validated("Empty", data);
        return jsonResponse(await store.revokeToken(rawToken));
      }
      const accept = /^\/v1\/pairing\/invitations\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/accept$/.exec(path);
      if (accept) { validated("Empty", data); return jsonResponse(await store.acceptInvite(actor, accept[1])); }
      const revoke = /^\/v1\/relationships\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/revoke$/.exec(path);
      if (revoke) { validated("Empty", data); return jsonResponse(await store.revokePeer(actor, revoke[1])); }
      const task = /^\/v1\/inbox\/([A-Za-z0-9][A-Za-z0-9_.:-]{0,127})\/(renew|complete|resume)$/.exec(path);
      if (task) {
        if (task[2] === "renew") return jsonResponse(await store.renew(actor, task[1], validated("RenewInput", data)));
        if (task[2] === "complete") return jsonResponse(await store.complete(actor, task[1], validated("CompleteInput", data)));
        return jsonResponse(await store.resume(actor, task[1], validated("Empty", data)));
      }
    }
    return errorResponse(404, "not_found", "Endpoint not found.");
  } catch (error) {
    if (error instanceof APIError) return errorResponse(error.status, error.code, error.message);
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (code === "configuration_missing" || code === "configuration_invalid" || code === "not_configured") {
      return errorResponse(503, "service_not_configured", "The relay's database or credential configuration is not ready.");
    }
    // Never return or log a DB error: it can include a DSN, SQL parameters or tokens.
    return errorResponse(503, "database_unavailable", "The relay operation is unavailable. Retry the same operation safely.");
  }
}
