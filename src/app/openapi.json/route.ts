import { openApiDocument } from "../../lib/openapi";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(): Promise<Response> {
  try {
    return Response.json(openApiDocument(process.env.RELAY_PUBLIC_URL), { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: { code: "configuration_invalid", message: "OpenAPI public URL configuration is invalid." } }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
