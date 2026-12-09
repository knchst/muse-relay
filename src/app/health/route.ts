export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(): Promise<Response> {
  return Response.json({ status: "ok", service: "muse-relay" }, { headers: { "Cache-Control": "no-store" } });
}
