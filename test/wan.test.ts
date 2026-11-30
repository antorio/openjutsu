import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { nodeDescriber } from "../lib/progress.ts";
import { inspectSetup, setupGraph, type NodeRegistry } from "../lib/setup.ts";
import { isLink, type ApiGraph } from "../lib/simple.ts";
import { buildWan, WAN_NODES, WAN_STAGES, wanCanvas, wanFrames, wanWindows, type WanSettings } from "../lib/wan.ts";

const source: ApiGraph = JSON.parse(readFileSync(new URL("../workflows/wan.api.json", import.meta.url), "utf8"));
const settings: WanSettings = { target: "person", margin: "normal", resolution: "480p", relight: true, seed: 7 };
const hd = { width: 1920, height: 1080 };

test("Wan renders at 480 or 720 px on the short side, the long side keeping the shape in steps of 16", () => {
  assert.deepEqual(wanCanvas(1920, 1080, "480p"), { width: 848, height: 480 });
  assert.deepEqual(wanCanvas(1920, 1080, "720p"), { width: 1280, height: 720 });
  assert.deepEqual(wanCanvas(1080, 1920, "480p"), { width: 480, height: 848 });
  assert.deepEqual(wanCanvas(720, 720, "720p"), { width: 720, height: 720 });
  assert.deepEqual(wanCanvas(640, 480, "720p"), { width: 960, height: 720 });
});

test("windows are 77 frames at most and 4k + 1 each, repeat 5 frames, and cover the part with the last one no longer than needed", () => {
  assert.deepEqual(wanWindows(wanFrames(30)), [77, 77, 77, 77, 77, 77, 49]);
  assert.deepEqual(wanWindows(wanFrames(2)), [33]);
  assert.deepEqual(wanWindows(77), [77]);
  assert.deepEqual(wanWindows(78), [77, 9]);
  assert.deepEqual(wanWindows(0), []);
  for (let frames = 1; frames <= 600; frames++) {
    const lengths = wanWindows(frames);
    const covered = lengths.reduce((sum, length) => sum + length, 0) - 5 * (lengths.length - 1);
    assert.ok(lengths.every((length) => length <= 77 && length % 4 === 1), `${frames}: ${lengths}`);
    assert.ok(covered >= frames && covered - frames < 4, `${frames} frames, ${covered} covered`);
  }
});

test("a 30 s part becomes seven windows, each continuing from the one before, joined and cut to the frames loaded", () => {
  const graph = buildWan(source, settings, hd, { start: 2, length: 30 });
  assert.deepEqual(Object.keys(graph).filter((id) => /^w\d+_sample$/.test(id)), [1, 2, 3, 4, 5, 6, 7].map((k) => `w${k}_sample`));
  assert.equal(graph.w1_anim.inputs.continue_motion, undefined);
  assert.equal(graph.w1_anim.inputs.video_frame_offset, 0);
  for (let k = 2; k <= 7; k++) {
    const anim = graph[`w${k}_anim`].inputs;
    assert.deepEqual(anim.continue_motion, [`w${k - 1}_frames`, 0]);
    assert.deepEqual(anim.video_frame_offset, [`w${k - 1}_anim`, 5]);
    assert.deepEqual([anim.width, anim.height, anim.length], [848, 480, k === 7 ? 49 : 77]);
    // Everything else a window reads is its own window's or the shared inputs.
    for (const name of ["sample", "trim", "decode", "frames"]) {
      for (const value of Object.values(graph[`w${k}_${name}`].inputs)) if (isLink(value) && value[0].startsWith("w")) assert.match(value[0], new RegExp(`^w${k}_`));
    }
    assert.equal(graph[`w${k}_sample`].inputs.seed, 7);
  }
  assert.deepEqual(graph[WAN_NODES.join].inputs, Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((i) => [`images.image${i}`, [`w${i + 1}_frames`, 0]])));
  assert.deepEqual(graph["31"].inputs, { batch_index: 0, length: [WAN_NODES.video, 1], image: [WAN_NODES.join, 0] });
  assert.deepEqual(graph["32"].inputs.audio, [WAN_NODES.video, 2]);
  // 16 fps frames from 2 s on, loaded just over the render size and centre-cropped to it.
  const video = graph[WAN_NODES.video].inputs;
  assert.deepEqual([video.force_rate, video.skip_first_frames, video.frame_load_cap, video.custom_width, video.custom_height], [16, 32, 480, 854, 480]);
  assert.deepEqual([graph[WAN_NODES.frames].inputs.width, graph[WAN_NODES.frames].inputs.height, graph[WAN_NODES.frames].inputs.crop], [848, 480, "center"]);
  assert.deepEqual([graph[WAN_NODES.fitted].inputs.target_width, graph[WAN_NODES.fitted].inputs.target_height], [848, 480]);
  assert.equal(graph[WAN_NODES.faces].inputs.resolution, 480);
  assert.equal(graph[WAN_NODES.bodies].inputs.resolution, 480);
  assert.equal(graph[WAN_NODES.preview].inputs.batch_index, 240);
  // Normal is 40 px at SAM's 1008 px, so 34 px at 848.
  assert.equal(graph[WAN_NODES.grow].inputs.expand, 34);
  assert.deepEqual(graph[WAN_NODES.sampling].inputs.model, [WAN_NODES.relight, 0]);
  assert.equal(source.w2_anim, undefined, "the file keeps one window");
});

test("the other settings reach the graph: what SAM tracks, the margin, 720p, the seed, and relight off", () => {
  const graph = buildWan(source, { target: "dancer", margin: "loose", resolution: "720p", relight: false, seed: 3 }, { width: 1080, height: 1920 }, { start: 0, length: 4 });
  assert.equal(graph[WAN_NODES.target].inputs.text, "dancer");
  assert.equal(graph[WAN_NODES.grow].inputs.expand, 76);
  assert.deepEqual([graph.w1_anim.inputs.width, graph.w1_anim.inputs.height, graph.w1_anim.inputs.length], [720, 1280, 65]);
  assert.equal(graph.w2_anim, undefined);
  assert.equal(graph.w1_sample.inputs.seed, 3);
  assert.equal(graph[WAN_NODES.relight], undefined);
  assert.deepEqual(graph[WAN_NODES.sampling].inputs.model, [WAN_NODES.speedLora, 0]);
  assert.throws(() => buildWan(source, settings, hd, { start: 0, length: 0 }), /length of the part/);
});

test("progress names a Wan window by its node in the file, and every other node has a stage", () => {
  const describe = nodeDescriber(source);
  assert.deepEqual(describe("w3_sample"), { title: "Wan: generate the window", classType: "KSampler", clip: 3 });
  assert.deepEqual(describe("w1_decode"), { title: "Wan: decode the window", classType: "VAEDecode", clip: 1 });
  assert.deepEqual(describe("31"), { title: "The part's frames", classType: "ImageFromBatch", clip: null });
  assert.equal(describe("w3_unknown"), null);
  for (const [id, node] of Object.entries(source)) if (!id.startsWith("w")) assert.ok(WAN_STAGES[node._meta!.title!], `${id}: ${node._meta!.title}`);
});

test("the setup check names Wan's packs, Openjutsu's own node and the CLIP vision model", () => {
  const graph = setupGraph(source, { kind: "wan", settings });
  const registry: NodeRegistry = Object.fromEntries(Object.values(graph).map((node) => [node.class_type, { input: { required: {} } }]));
  for (const type of ["DWPreprocessor", "BlockifyMask", "OpenjutsuMainPersonMask"]) delete registry[type];
  registry.CLIPVisionLoader = { input: { required: { clip_name: [[]] } } };
  const result = inspectSetup(graph, registry);
  assert.deepEqual(result.packs.map((pack) => [pack.url, pack.nodes]).sort(), [
    ["https://github.com/Fannovel16/comfyui_controlnet_aux", ["DWPreprocessor"]],
    ["https://github.com/antorio/openjutsu/tree/linux-gpu/custom_nodes/ComfyUI-Openjutsu", ["OpenjutsuMainPersonMask"]],
    ["https://github.com/kijai/ComfyUI-KJNodes", ["BlockifyMask"]],
  ]);
  assert.deepEqual(result.models, [{ name: "clip_vision_h.safetensors", folder: "clip_vision" }]);
});
