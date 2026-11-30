// Live progress for a page that cannot hold an event stream open. Cloudflare's quick tunnels deliver a streamed response
// only when it ends (measured: an event every 2 s for 20 s arrived all at once at the end, and a stream silent for 2 min
// was cut with nothing delivered), so through one the progress view polls GET /api/jobs/<id> instead. This side of the
// tunnel still reads the proxy's event stream as it comes, keeps each polled job's latest progress and mask preview, and
// that request returns them.
import type { Job } from "@comfyorg/sdk";
import { loadGraph, rawJobEvents, readResume, TERMINAL, type JobKind } from "./comfy.ts";
import { nextProgress, nodeDescriber, type LiveProgress } from "./progress.ts";
import { isResumeOutput, type Resume } from "./resume.ts";

// resume: the clip the run started at, when the resume node said (lib/resume.ts).
export type LiveState = { progress: LiveProgress | null; preview: string | null; resume: Resume | null };
type Watch = { state: LiveState; asked: number; controller: AbortController };

// A watch ends with its job, or once no page has asked for it for a while.
const FORGET_AFTER = 2 * 60_000;
const MAX_WATCHES = 4; // comfy-api-proxy serves 8 event streams at once; leave room for the pages' own
const watches = ((globalThis as { [key: symbol]: unknown })[Symbol.for("openjutsu.live")] ??= new Map()) as Map<string, Watch>;

export function liveState(job: Job, kind: JobKind): LiveState | null {
  const watch = watches.get(job.id);
  if (watch) {
    watch.asked = Date.now();
    return watch.state;
  }
  if (TERMINAL.has(job.status) || watches.size >= MAX_WATCHES) return null;
  const started: Watch = { state: { progress: null, preview: null, resume: null }, asked: Date.now(), controller: new AbortController() };
  watches.set(job.id, started);
  void follow(job, kind, started);
  return started.state;
}

async function follow(job: Job, kind: JobKind, watch: Watch) {
  const idle = setInterval(() => {
    if (Date.now() - watch.asked > FORGET_AFTER) watch.controller.abort();
  }, 30_000);
  try {
    const describe = nodeDescriber(await loadGraph(kind));
    for await (const { event, data } of rawJobEvents(job, watch.controller.signal)) {
      if (event === "progress") {
        const node = describe(typeof data.current_node === "string" ? data.current_node : null);
        if (node) watch.state.progress = nextProgress(watch.state.progress, node, (data.step as number | undefined) ?? null, (data.steps as number | undefined) ?? null);
      } else if (event === "output" && String(data.content_type).startsWith("image/")) {
        watch.state.preview = `/api/jobs/${job.id}/outputs/${data.id}`;
      } else if (event === "output" && isResumeOutput(data)) {
        watch.state.resume = (await readResume(job.id, String(data.id))) ?? watch.state.resume;
      } else if (event === "status" && TERMINAL.has(String(data.status))) {
        break;
      }
    }
  } catch {
    // The proxy restarted or the job is gone; the page's poll reports that on its own.
  } finally {
    clearInterval(idle);
    watch.controller.abort();
    watches.delete(job.id);
  }
}
