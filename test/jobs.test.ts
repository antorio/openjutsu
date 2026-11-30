import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fakeProxy } from "./proxy.ts";

// next/server has no exports map, so Node's ESM resolver needs the file name.
register("data:text/javascript,export const resolve = (specifier, context, next) => next(specifier === 'next/server' ? 'next/server.js' : specifier, context);");

const proxy = await fakeProxy();
const temp = await mkdtemp(join(tmpdir(), "openjutsu-test-"));
process.env.COMFY_BASE_URL = proxy.url;
process.env.COMFYUI_URL = `${proxy.url}/`;
process.env.TMPDIR = temp;
delete process.env.OPENJUTSU_PASSWORD;
delete process.env.COMFY_API_KEY;
const { POST } = await import("../app/api/jobs/route.ts");
const { GET: getModels } = await import("../app/api/models/route.ts");
const { GET: getOutput } = await import("../app/api/jobs/[id]/outputs/[outputId]/route.ts");
const { GET: getJobRoute } = await import("../app/api/jobs/[id]/route.ts");
const { client } = await import("../lib/comfy.ts");
// Each submitted job is watched until it ends; end them all so the watchers return.
test.after(async () => {
  for (const job of proxy.jobs.values()) if (job.status === "queued") proxy.finish(job.id, "canceled");
  const inputs = (globalThis as { [key: symbol]: Map<string, unknown> })[Symbol.for("openjutsu.inputs")];
  await until(() => inputs.size === 0);
  await proxy.close();
});

let unique = 0;
const mp4 = () => new File([new Uint8Array([0, 0, 0, 0x18]), "ftypisom", `clip ${++unique}`], "clip.mp4", { type: "video/mp4" });
const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), `photo ${++unique}`], "photo.png", { type: "image/png" });
const SIMPLE = { mode: "simple", role: "", resolution: "480p", motion: "512", seed: "1", clip_seconds: "6", steps: "8", model: "base.safetensors" };

function post(fields: Record<string, string | File>) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  return POST(new Request("http://127.0.0.1:3000/api/jobs", { method: "POST", body: form }));
}

async function until(condition: () => boolean) {
  for (let waited = 0; !condition(); waited += 50) {
    if (waited > 8000) throw new Error("Timed out");
    await sleep(50);
  }
}

const leftovers = async () => (await readdir(temp)).filter((name) => name.startsWith("openjutsu-"));

test("uploads stream from temp files, which are gone once the job is submitted", async () => {
  const video = mp4();
  const response = await post({ ...SIMPLE, video, picture: png() });
  assert.equal(response.status, 202, JSON.stringify(await response.clone().json()));
  const job = await response.json();
  const inputs = proxy.jobs.get(job.id)!.inputs.map((id) => proxy.assets.get(id)!);
  assert.deepEqual(inputs.map((asset) => [asset.filePath, asset.size]).sort(), [["clip.mp4", video.size], ["photo.png", 8 + `photo ${unique}`.length]]);
  assert.deepEqual(await leftovers(), []);
});

test("files are checked by their first bytes, not their declared type", async () => {
  const uploads = proxy.uploads.length;
  const fake = new File(["<html>not a video</html>"], "clip.mp4", { type: "video/mp4" });
  let response = await post({ mode: "mask", video: fake });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /MP4, MOV, MKV, WebM or AVI/);
  response = await post({ ...SIMPLE, video: mp4(), picture: new File(["GIF89a......"], "photo.png", { type: "image/png" }) });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /PNG, JPEG or WebP/);
  response = await post({ mode: "mask", video: new File([], "clip.mp4", { type: "video/mp4" }) });
  assert.equal((await response.json()).error, "Drop a source video.");
  assert.equal(proxy.uploads.length, uploads);
  assert.deepEqual(await leftovers(), []);
});

test("a job's uploads are deleted once it ends, and never its outputs", async () => {
  const job = await (await post({ mode: "mask", video: mp4() })).json();
  const [input] = proxy.jobs.get(job.id)!.inputs;
  const result = proxy.output(job.id, "video/mp4");
  await sleep(700);
  assert.deepEqual(proxy.deleted, [], "a running job keeps its inputs");
  proxy.finish(job.id, "failed", [result]);
  await until(() => proxy.deleted.includes(input));
  assert.ok(proxy.assets.has(result.id));
});

test("a shared upload is deleted after the last job using it, and one this app did not upload is kept", async () => {
  const video = mp4();
  const first = await (await post({ mode: "mask", video })).json();
  const second = await (await post({ mode: "people", role: "the dancer", resolution: "480p", video })).json();
  const [input] = proxy.jobs.get(first.id)!.inputs;
  assert.deepEqual(proxy.jobs.get(second.id)!.inputs, [input], "the proxy hands identical bytes the same asset");
  proxy.finish(first.id);
  await sleep(1500);
  assert.ok(!proxy.deleted.includes(input));
  proxy.finish(second.id, "canceled");
  await until(() => proxy.deleted.includes(input));
  assert.equal(proxy.deleted.filter((id) => id === input).length, 1);

  const bytes = new Uint8Array(await mp4().arrayBuffer());
  const theirs = await client().assets.fromBytes(bytes, { filename: "clip.mp4" }).commit();
  const reused = await (await post({ mode: "mask", video: new File([bytes], "clip.mp4", { type: "video/mp4" }) })).json();
  assert.deepEqual(proxy.jobs.get(reused.id)!.inputs, [theirs]);
  proxy.finish(reused.id);
  await sleep(1500);
  assert.ok(proxy.assets.has(theirs));
});

test("uploads for a submission the proxy rejects are deleted at once", async () => {
  proxy.state.rejectJobs = true;
  const response = await post({ mode: "mask", video: mp4() });
  proxy.state.rejectJobs = false;
  assert.equal(response.status, 502);
  const upload = proxy.uploads.at(-1)!;
  assert.ok(proxy.deleted.includes(upload.id));
  assert.deepEqual(await leftovers(), []);
});

test("outputs are served only for their own job, as video, image or JSON, with nosniff", async () => {
  const job = await (await post({ mode: "mask", video: mp4() })).json();
  const other = await (await post({ mode: "mask", video: mp4() })).json();
  const [input] = proxy.jobs.get(job.id)!.inputs;
  const preview = proxy.output(job.id, "image/png", "png");
  const foreign = proxy.output(other.id, "image/png", "theirs");
  const page = proxy.output(job.id, "text/html", "<script>alert(1)</script>");
  const loose = proxy.output(undefined, "image/png", "no job");
  const fetchOutput = (outputId: string) => getOutput(new Request(`http://127.0.0.1:3000/api/jobs/${job.id}/outputs/${outputId}`), { params: Promise.resolve({ id: job.id, outputId }) });

  let response = await fetchOutput(preview.id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "image/png");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(await response.text(), "png");
  for (const id of [input, foreign.id, loose.id, "missing"]) assert.equal((await fetchOutput(id)).status, 404, id);
  assert.equal((await fetchOutput(page.id)).status, 502);

  const data = proxy.output(job.id, "application/json; charset=utf-8", "{}");
  proxy.finish(job.id, "succeeded", [data]);
  response = await fetchOutput(data.id);
  assert.equal(response.headers.get("Content-Type"), "application/json");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
});

test("a polled job reports its status, and a job the proxy forgot answers 404", async () => {
  const job = await (await post({ mode: "mask", video: mp4() })).json();
  const check = (id: string) => getJobRoute(new Request(`http://127.0.0.1:3000/api/jobs/${id}`), { params: Promise.resolve({ id }) });

  let response = await check(job.id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal((await response.json()).status, "queued");

  const video = proxy.output(job.id, "video/mp4", "mp4");
  proxy.finish(job.id, "succeeded", [video]);
  const done = await (await check(job.id)).json();
  assert.equal(done.status, "succeeded");
  assert.equal(done.video.url, `/api/jobs/${job.id}/outputs/${video.id}`);

  response = await check("forgotten-job");
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error, "This job is no longer available.");
  assert.equal((await check("http-not-an-id")).status, 400);
});

test("COMFYUI_URL may end in a slash, and a failed model list is reported instead of skipping the check", async () => {
  assert.deepEqual(await (await getModels(new Request("http://127.0.0.1:3000/api/models"))).json(), { models: ["base.safetensors"], loras: ["style.safetensors", "minimax_h3_DMAD.safetensors"], textEncoders: ["encoder.safetensors"], vaes: ["video.safetensors", "audio.safetensors"] });
  let response = await post({ ...SIMPLE, model: "other.safetensors", video: mp4(), picture: png() });
  assert.equal((await response.json()).error, "Choose a base model ComfyUI has.");

  const unet = proxy.models.UNETLoader;
  Reflect.deleteProperty(proxy.models, "UNETLoader");
  try {
    response = await getModels(new Request("http://127.0.0.1:3000/api/models"));
    assert.equal(response.status, 502);
    assert.deepEqual({ ...(await response.json()), error: undefined }, { models: [], loras: [], textEncoders: [], vaes: [], error: undefined });
    response = await post({ ...SIMPLE, video: mp4(), picture: png() });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /COMFYUI_URL/);
  } finally {
    proxy.models.UNETLoader = unet;
  }
});

test("three uploads can arrive at once, and a fourth is asked to wait", async () => {
  const stalled = Array.from({ length: 3 }, () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    const headers = { "Content-Type": "multipart/form-data; boundary=x" };
    return { controller, response: POST(new Request("http://127.0.0.1:3000/api/jobs", { method: "POST", body, duplex: "half", headers } as RequestInit)) };
  });
  const busy = await post({ mode: "mask", video: mp4() });
  assert.equal(busy.status, 429);
  for (const { controller } of stalled) controller.close();
  for (const { response } of stalled) assert.equal((await response).status, 400);
  assert.equal((await post({ mode: "mask", video: mp4() })).status, 202);
  assert.deepEqual(await leftovers(), []);
});

test("encoder and VAE selections are validated against ComfyUI before uploads", async () => {
  const uploads = proxy.uploads.length;
  for (const field of ["text_encoder", "video_vae", "audio_vae"]) {
    const response = await post({ ...SIMPLE, [field]: "missing.safetensors", video: mp4(), picture: png() });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /ComfyUI has/);
  }
  assert.equal(proxy.uploads.length, uploads);
  const response = await post({ ...SIMPLE, text_encoder: "encoder.safetensors", video_vae: "video.safetensors", audio_vae: "audio.safetensors", acceleration: "spectrum", video: mp4(), picture: png() });
  assert.equal(response.status, 202, JSON.stringify(await response.clone().json()));
});

test("the submission API rejects Spectrum with known or manually marked speed LoRAs", async () => {
  const uploads = proxy.uploads.length;
  for (const fields of [
    { lora: "minimax_h3_DMAD.safetensors", lora_speed: "false" },
    { lora: "style.safetensors", lora_speed: "true" },
  ]) {
    const response = await post({ ...SIMPLE, ...fields, lora_strength: "1", acceleration: "spectrum", video: mp4(), picture: png() });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /speed LoRA/);
  }
  const invalid = await post({ ...SIMPLE, acceleration: "unknown", video: mp4(), picture: png() });
  assert.equal(invalid.status, 400);
  assert.equal(proxy.uploads.length, uploads);
  const response = await post({ ...SIMPLE, lora: "style.safetensors", lora_strength: "1", acceleration: "spectrum", video: mp4(), picture: png() });
  assert.equal(response.status, 202);
});


test("visual describers are validated before upload and reach swaps and Find people", async () => {
  for (const mode of ["simple", "people"]) {
    const uploads = proxy.uploads.length;
    const invalid = await post({ ...SIMPLE, mode, role: "the dancer - white polo, jeans", describer: "../missing.safetensors", video: mp4(), picture: png() });
    assert.equal(invalid.status, 400);
    assert.match((await invalid.json()).error, /visual describer/);
    assert.equal(proxy.uploads.length, uploads);
    const response = await post({ ...SIMPLE, mode, role: "the dancer - white polo, jeans", describer: "encoder.safetensors", video: mp4(), picture: png() });
    assert.equal(response.status, 202, JSON.stringify(await response.clone().json()));
    const job = await response.json();
    const workflow = JSON.stringify(proxy.jobs.get(job.id)!.workflow);
    assert.match(workflow, /encoder\.safetensors/);
    assert.doesNotMatch(workflow, /qwen3vl_8b_int8_convrot/);
  }
});

test("swap and check videos load at the job's size from the page's source size; post-processing loads them as they are", async () => {
  type Node = { class_type: string; inputs: Record<string, unknown> };
  const loaded = async (fields: Record<string, string | File>) => {
    const response = await post(fields);
    assert.equal(response.status, 202, JSON.stringify(await response.clone().json()));
    const workflow = proxy.jobs.get((await response.json()).id)!.workflow as Record<string, Node>;
    const video = Object.values(workflow).find((node) => node.class_type === "VHS_LoadVideo")!;
    return [video.inputs.custom_width, video.inputs.custom_height];
  };
  const hd = { source_width: "1920", source_height: "1080" };
  // SIMPLE renders at 480p, so SAM's 1008 px is the largest reader.
  assert.deepEqual(await loaded({ ...SIMPLE, ...hd, video: mp4(), picture: png() }), [1008, 567]);
  assert.deepEqual(await loaded({ ...SIMPLE, ...hd, resolution: "736p", video: mp4(), picture: png() }), [1312, 738]);
  assert.deepEqual(await loaded({ mode: "mask", ...hd, video: mp4() }), [1008, 567]);
  // Without the page's size, or with one it cannot have read, the export's 0 x 0 stays.
  assert.deepEqual(await loaded({ ...SIMPLE, video: mp4(), picture: png() }), [0, 0]);
  assert.deepEqual(await loaded({ ...SIMPLE, source_width: "1920", source_height: "abc", video: mp4(), picture: png() }), [0, 0]);
  // Fix faces pastes onto the video's own frames.
  assert.deepEqual(await loaded({ mode: "face", ...hd, style: "photo", seed: "1", clip_seconds: "6", steps: "8", model: "base.safetensors", video: mp4(), picture: png() }), [0, 0]);
});

test("a Wan swap is one job over the part in windows, and needs the part's length and the video's size", async () => {
  type Node = { class_type: string; inputs: Record<string, unknown> };
  const WAN = { mode: "wan", resolution: "480p", seed: "5", margin: "normal", target: "person", source_width: "1920", source_height: "1080", start: "1.00", length: "12.00" };
  const rejected = async (fields: Record<string, string>, message: RegExp) => {
    const response = await post({ ...WAN, ...fields, video: mp4(), picture: png() });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, message);
  };
  await rejected({ length: "0" }, /video's length/);
  await rejected({ source_width: "" }, /video's size/);
  await rejected({ length: "31" }, /up to 30 s at 480p/);
  await rejected({ length: "16", resolution: "720p" }, /up to 15 s at 720p/);
  await rejected({ resolution: "736p" }, /480p or 720p/);

  const response = await post({ ...WAN, video: mp4(), picture: png() });
  assert.equal(response.status, 202, JSON.stringify(await response.clone().json()));
  const body = await response.json();
  proxy.finish(body.id, "canceled");
  assert.equal(body.resumable, undefined, "a Wan job has no clips to resume");
  const workflow = proxy.jobs.get(body.id)!.workflow as Record<string, Node>;
  // 12 s at 16 fps is 192 frames: windows of 77 and 77 cover 149, and the last repeats 5 for the 43 left, rounded up to 49.
  assert.deepEqual(Object.keys(workflow).filter((id) => id.endsWith("_anim")).map((id) => workflow[id].inputs.length), [77, 77, 49]);
  assert.deepEqual([workflow["1"].inputs.skip_first_frames, workflow["1"].inputs.frame_load_cap], [16, 192]);
  assert.equal(workflow.w3_sample.inputs.seed, 5);
  assert.ok(workflow["16"], "relight is on unless the page turns it off");
  // The soundtrack reaches the video through the pack's silence fallback, as in every other workflow.
  assert.deepEqual(workflow["32"].inputs.audio, ["1_soundtrack", 0]);
  assert.equal(workflow["1_soundtrack"].class_type, "H3SoundtrackOrSilence");
  assert.notEqual(workflow["1"].inputs.video, "", "the video is uploaded");
  assert.notEqual(workflow["3"].inputs.image, "", "the picture is uploaded");
});

test("a polled running job brings its latest progress and mask preview, read from the proxy's event stream here", async () => {
  const response = await post({ ...SIMPLE, video: mp4(), picture: png() });
  assert.equal(response.status, 202);
  const { id } = await response.json();
  const check = async (query: string) => (await getJobRoute(new Request(`http://127.0.0.1:3000/api/jobs/${id}${query}`), { params: Promise.resolve({ id }) })).json();

  assert.equal((await check("")).live, undefined, "without the kind, no live progress");
  let body = await check("?kind=simple");
  for (let waited = 0; !body.live?.progress && waited < 4000; waited += 50) {
    await sleep(50);
    body = await check("?kind=simple");
  }
  assert.deepEqual(body.live.progress, { title: "Sample Video + Audio", classType: "SamplerCustomAdvanced", clip: 1, step: 2, steps: 6, pass: 1 });
  assert.equal(body.live.preview, `/api/jobs/${id}/outputs/preview-${id}`);

  proxy.finish(id, "succeeded");
  body = await check("?kind=simple");
  assert.equal(body.status, "succeeded");
  assert.equal(body.live, undefined, "a finished job has no live progress");
  const watches = (globalThis as { [key: symbol]: Map<string, unknown> })[Symbol.for("openjutsu.live")];
  await until(() => !watches.has(id));
});

test("a chain job's run name names its inputs, and with the resume node in ComfyUI it starts after the saved clips", async () => {
  type Node = { class_type: string; inputs: Record<string, unknown> };
  const video = mp4();
  const picture = png();
  const submitted = async (fields: Record<string, string | File>) => {
    const response = await post(fields);
    assert.equal(response.status, 202, JSON.stringify(await response.clone().json()));
    const body = await response.json();
    proxy.finish(body.id, "canceled");
    const workflow = proxy.jobs.get(body.id)!.workflow as Record<string, Node>;
    const start = Object.values(workflow).find((node) => node.class_type === "MiniMaxH3ChainLoopStart")!;
    return { body, workflow, start, name: String(workflow.inputs_run_name.inputs.string_b) };
  };

  const first = await submitted({ ...SIMPLE, video, picture });
  assert.equal(first.body.resumable, false);
  assert.equal(first.start.inputs.start_clip, 1, "without the node, Loop Start starts at clip 1 as before");
  assert.equal(first.workflow.resume_point, undefined);
  assert.equal((await submitted({ ...SIMPLE, video, picture })).name, first.name, "the same inputs, the same run name");
  assert.notEqual((await submitted({ ...SIMPLE, margin: "loose", video, picture })).name, first.name, "the mask margin is not in the Swap Plan's hash");
  assert.notEqual((await submitted({ ...SIMPLE, video: mp4(), picture })).name, first.name);

  proxy.state.resumeNode = true;
  try {
    const resumed = await submitted({ ...SIMPLE, video, picture });
    assert.equal(resumed.body.resumable, true);
    assert.equal(resumed.name, first.name, "the resume node is added after the run is named");
    assert.deepEqual(resumed.start.inputs.start_clip, ["resume_point", 0]);
    assert.deepEqual(resumed.workflow.resume_point.inputs, { plan: resumed.start.inputs.plan, source_timeline: resumed.start.inputs.source_timeline });
    // Post-processing has no clips to resume.
    const face = await post({ mode: "face", style: "photo", seed: "1", clip_seconds: "6", steps: "8", model: "base.safetensors", video: mp4(), picture: png() });
    const faceBody = await face.json();
    proxy.finish(faceBody.id, "canceled");
    assert.equal(faceBody.resumable, undefined);
  } finally {
    proxy.state.resumeNode = false;
  }
});

test("where a resumed job started reaches the page through the event stream and through polls, and is not the job's data", async () => {
  proxy.state.resumeNode = true;
  let id = "";
  try {
    id = (await (await post({ ...SIMPLE, video: mp4(), picture: png() })).json()).id;
  } finally {
    proxy.state.resumeNode = false;
  }
  const { GET: events } = await import("../app/api/jobs/[id]/events/route.ts");
  const abort = new AbortController();
  const stream = await events(new Request(`http://127.0.0.1:3000/api/jobs/${id}/events?kind=simple`, { signal: abort.signal }), { params: Promise.resolve({ id }) });
  const reader = stream.body!.getReader();
  let text = "";
  while (!text.includes('"type":"resume"')) text += new TextDecoder().decode((await reader.read()).value);
  abort.abort();
  assert.ok(text.includes('{"type":"resume","resume":{"startClip":3,"clips":5}}'), text);

  const check = async () => (await getJobRoute(new Request(`http://127.0.0.1:3000/api/jobs/${id}?kind=simple`), { params: Promise.resolve({ id }) })).json();
  let body = await check();
  for (let waited = 0; !body.live?.resume && waited < 4000; waited += 50) {
    await sleep(50);
    body = await check();
  }
  assert.deepEqual(body.live.resume, { startClip: 3, clips: 5 });

  const resumeFile = [...proxy.assets.values()].find((asset) => asset.jobId === id && asset.filePath.startsWith("openjutsu_resume_"))!;
  proxy.finish(id, "succeeded", [proxy.output(id, "video/mp4", "mp4"), resumeFile]);
  body = await check();
  assert.equal(body.status, "succeeded");
  assert.ok(body.video);
  assert.equal(body.data, null, "the resume file is not what Find people or a montage reports");
  const watches = (globalThis as { [key: symbol]: Map<string, unknown> })[Symbol.for("openjutsu.live")];
  await until(() => !watches.has(id));
});
