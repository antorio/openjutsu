import { apiAccess, HttpError } from "../../../../lib/http.ts";
import { NextResponse } from "next/server";
import { NotFound } from "@comfyorg/sdk";
import { getJob, JOB_KINDS, publicJob, TERMINAL, type JobKind } from "../../../../lib/comfy.ts";
import { liveState } from "../../../../lib/live.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The progress view polls this alongside the event stream, which some tunnels do not carry. With ?kind=, a running job
// also comes with its latest progress and mask preview (lib/live.ts). The proxy forgets jobs when it restarts; 404 tells
// the page the job is no longer available, as the event stream's "expired" does.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = apiAccess(request);
  if (denied) return denied;
  try {
    const { id } = await params;
    const job = await getJob(id);
    const kind = new URL(request.url).searchParams.get("kind");
    const live = kind && JOB_KINDS.includes(kind as JobKind) && !TERMINAL.has(job.status) ? liveState(job, kind as JobKind) : null;
    return NextResponse.json({ ...publicJob(job), ...(live ? { live } : {}) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof NotFound) return NextResponse.json({ error: "This job is no longer available." }, { status: 404 });
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unable to check the job." }, { status: error instanceof HttpError ? error.status : 502 });
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const denied = apiAccess(request);
  if (denied) return denied;
  try {
    const { id } = await params;
    const job = await getJob(id);
    return NextResponse.json(publicJob(await job.cancel()));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Unable to cancel the job." }, { status: error instanceof HttpError ? error.status : 502 });
  }
}
