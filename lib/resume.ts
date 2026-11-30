// Generating again after a run stopped continues after the clips it saved. Context Loop saves each finished clip
// under the Production Plan's run name, but Loop Start continues from them only when its start_clip is above 1, so
// custom_nodes/ComfyUI-Openjutsu has a node that picks that clip in ComfyUI, where the saved clips are.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { isLink, suffixRunName, type ApiGraph } from "./simple.ts";

export const RESUME_NODE = "OpenjutsuResumePoint";
// The JSON the node saves for the app: where the run started and how many clips the plan has.
export const RESUME_FILE = /^openjutsu_resume_\d+_\.json$/;
export type Resume = { startClip: number; clips: number };

async function fileDigest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

// JSON with sorted keys, so the same graph always gives the same text.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

// The Swap Plan's run name hashes a sample of the frames (every 24th frame, every 32nd pixel, colours averaged), the
// pictures and its own settings, and nothing else: not the mask settings, the soundtrack, or which nodes the request
// kept. So every chain job's run name also names a digest of its whole graph and of the files it uploads, in order,
// and a resume only continues from clips made with exactly these inputs. The whole digest is also the Production
// Plan's generation fingerprint, which Context Loop checks on resume itself (and warns about when it is empty). Call it
// once the graph is final.
export async function nameRunByInputs(graph: ApiGraph, files: string[]) {
  const hash = createHash("sha256").update(canonical(graph));
  for (const file of files) hash.update(await fileDigest(file));
  const digest = hash.digest("hex");
  suffixRunName(graph, "inputs_run_name", `_${digest.slice(0, 12)}`, "Run name for these exact inputs");
  const plan = Object.values(graph).find((node) => node.class_type === "MiniMaxH3ChainPlanModern")!;
  plan.inputs.generation_fingerprint = `openjutsu-inputs:${digest}`;
}

// Loop Start starts where the resume node says, which sees the same plan and soundtrack.
export function resumeAfterSavedClips(graph: ApiGraph) {
  const start = Object.values(graph).find((node) => node.class_type === "MiniMaxH3ChainLoopStart");
  if (!start) throw new Error("Expected a Loop Start node in the workflow.");
  const { plan, source_timeline: timeline } = start.inputs;
  graph.resume_point = {
    class_type: RESUME_NODE,
    inputs: { plan, ...(isLink(timeline) ? { source_timeline: timeline } : {}) },
    _meta: { title: "Start after the clips an earlier run saved" },
  };
  start.inputs.start_clip = ["resume_point", 0];
}

export function isResumeOutput(output: { name?: unknown; content_type?: unknown }) {
  return String(output.content_type).startsWith("application/json") && RESUME_FILE.test(String(output.name ?? ""));
}

export function parseResume(data: unknown): Resume | null {
  const { start_clip: startClip, clips } = (data ?? {}) as { start_clip?: unknown; clips?: unknown };
  return Number.isInteger(startClip) && Number.isInteger(clips) && (startClip as number) >= 1 && (startClip as number) <= (clips as number)
    ? { startClip: startClip as number, clips: clips as number }
    : null;
}
