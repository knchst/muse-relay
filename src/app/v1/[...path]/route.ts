import { handleRequest } from "../../../lib/http";
import { getStore } from "../../../lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(request: Request): Promise<Response> {
  return handleRequest(request, getStore);
}

export async function POST(request: Request): Promise<Response> {
  return handleRequest(request, getStore);
}
