// Person swap with Wan 2.2 Animate instead of H3, for Simple motion transfer. workflows/wan.api.json (written by
// workflows/build/openjutsu_wan_build.py) is Comfy's Wan 2.2 Animate template in its replacement mode, with SAM 3.1 and
// Openjutsu Main Person Mask for the mask. It holds the first window; each request adds the others, sets the sizes and
// joins the windows. Wan works at 16 fps, 77 frames a window, each window after the first continuing from the last 5
// frames of the one before, so there is no Context Loop and no resume: the whole part is one job.
import { MARGINS, SAM_SIZE, isLink, type ApiGraph, type Margin, type Section, type Size } from "./simple.ts";

export const WAN_FPS = 16;
export const WAN_RESOLUTIONS = ["480p", "720p"] as const;
export type WanResolution = (typeof WAN_RESOLUTIONS)[number];
// The longest part. Every frame of it stays in RAM several times over as float32: the frames, the background, the two pose
// videos, the windows and the joined result, about 8 copies, so about 19 GB for 30 s at 480p and 2.25 times that at 720p,
// beside the models, on Colab's 52 GB. 30 s is Swapjutsu's and Kawarimi's limit; 720p gets half. Estimates, not measured.
export const WAN_MAX_SECONDS: Record<WanResolution, number> = { "480p": 30, "720p": 15 };
const WINDOW = 77;
const CONTINUED = 5;
// A character picture smaller than this on its long side copies little of its look (Kawarimi's measurements).
export const WAN_PICTURE_SIDE = 1024;

export type WanSettings = { target: string; margin: Margin; resolution: WanResolution; relight: boolean; seed: number };

// What a Wan job is doing outside its windows, by node title, and roughly how far it is then; the windows take the rest.
const stage = (label: string, share: number, titles: string[]) => titles.map((title) => [title, { label, share }] as const);
export const WAN_STAGES: Record<string, { label: string; share: number }> = Object.fromEntries([
  ...stage("Loading the video", 0.01, ["Source video", "Soundtrack (silence if none)", "Frames at the render size", "Picture 1", "Character fitted into the frame"]),
  ...stage("Tracking the person", 0.02, ["SAM 3.1", "SAM: what to replace", "SAM 3.1 track every person", "Main person (+ headroom)"]),
  ...stage("Masking the person", 0.05, ["Grow mask", "Character area in 32 px blocks", "Background (character area blacked out)", "Preview frame", "Regenerated area (black)"]),
  ...stage("Reading the poses", 0.06, ["DWPose: faces", "DWPose: bodies and hands"]),
  ...stage("Loading Wan", 0.09, ["Wan 2.2 Animate", "LightX2V speed LoRA", "Relight LoRA", "Model sampling", "Wan text encoder", "Prompt", "Negative prompt", "Wan VAE", "CLIP vision", "CLIP vision of the character"]),
  ...stage("Saving the video", 0.99, ["Join the windows", "The part's frames", "Swapped video"]),
]);

// Node ids in workflows/wan.api.json; window nodes are w<window>_<name>.
export const WAN_NODES = {
  video: "1", frames: "2", picture: "3", fitted: "4", target: "6", grow: "9", faces: "12", bodies: "13",
  speedLora: "15", relight: "16", sampling: "17", join: "30", preview: "33",
};
const WINDOW_NODES = ["anim", "sample", "trim", "decode", "frames"];

// Short side 480 or 720 px, the long side keeping the source's shape; both multiples of 16, WanAnimateToVideo's step.
export function wanCanvas(width: number, height: number, resolution: WanResolution): Size {
  const short = parseInt(resolution);
  const long = Math.max(short, Math.round((Math.max(width, height) * short) / Math.min(width, height) / 16) * 16);
  return width >= height ? { width: long, height: short } : { width: short, height: long };
}

export const wanFrames = (seconds: number) => Math.round(seconds * WAN_FPS);

// Frames per window for a part of this many frames: 77 at most and 4k + 1 each, the last only as long as what is left needs.
export function wanWindows(frames: number): number[] {
  const fit = (needed: number) => Math.min(WINDOW, 4 * Math.ceil((needed - 1) / 4) + 1);
  if (!(frames >= 1)) return [];
  const lengths = [fit(frames)];
  for (let covered = lengths[0]; covered < frames; covered += lengths.at(-1)! - CONTINUED) lengths.push(fit(frames - covered + CONTINUED));
  return lengths;
}

// video: the source's width and height; section: the part, with its length in seconds (never 0, "to the end").
export function buildWan(source: ApiGraph, settings: WanSettings, video: Size, section: Section): ApiGraph {
  if (!(section.length > 0)) throw new Error("Wan needs the length of the part to use.");
  const graph: ApiGraph = structuredClone(source);
  const canvas = wanCanvas(video.width, video.height, settings.resolution);
  const frames = wanFrames(section.length);

  // The frames load at the render size or a little over, and are centre-cropped to it.
  const scale = Math.max(canvas.width / video.width, canvas.height / video.height);
  Object.assign(graph[WAN_NODES.video].inputs, {
    skip_first_frames: Math.round(section.start * WAN_FPS), frame_load_cap: frames,
    custom_width: Math.ceil(video.width * scale), custom_height: Math.ceil(video.height * scale),
  });
  Object.assign(graph[WAN_NODES.frames].inputs, canvas);
  Object.assign(graph[WAN_NODES.fitted].inputs, { target_width: canvas.width, target_height: canvas.height });
  for (const id of [WAN_NODES.faces, WAN_NODES.bodies]) graph[id].inputs.resolution = Math.min(canvas.width, canvas.height);
  graph[WAN_NODES.target].inputs.text = settings.target;
  // The margin is in pixels at SAM's 1008 px, as Check mask shows it.
  graph[WAN_NODES.grow].inputs.expand = Math.round((MARGINS[settings.margin] * Math.max(canvas.width, canvas.height)) / SAM_SIZE);
  if (!settings.relight) {
    delete graph[WAN_NODES.relight];
    graph[WAN_NODES.sampling].inputs.model = [WAN_NODES.speedLora, 0];
  }
  graph[WAN_NODES.preview].inputs.batch_index = Math.floor(frames / 2);

  const lengths = wanWindows(frames);
  Object.assign(graph.w1_anim.inputs, canvas, { length: lengths[0] });
  graph.w1_sample.inputs.seed = settings.seed;
  for (let k = 2; k <= lengths.length; k++) {
    for (const name of WINDOW_NODES) {
      const node = structuredClone(graph[`w1_${name}`]);
      for (const [input, value] of Object.entries(node.inputs)) {
        if (isLink(value) && value[0].startsWith("w1_")) node.inputs[input] = [`w${k}_${value[0].slice(3)}`, value[1]];
      }
      graph[`w${k}_${name}`] = node;
    }
    Object.assign(graph[`w${k}_anim`].inputs, {
      length: lengths[k - 1], continue_motion: [`w${k - 1}_frames`, 0], video_frame_offset: [`w${k - 1}_anim`, 5],
    });
    graph[WAN_NODES.join].inputs[`images.image${k - 1}`] = [`w${k}_frames`, 0];
  }

  for (const [id, node] of Object.entries(graph)) {
    for (const [name, value] of Object.entries(node.inputs)) {
      if (isLink(value) && !graph[value[0]]) throw new Error(`Node ${id}.${name} still links to removed node ${value[0]}.`);
    }
  }
  return graph;
}
