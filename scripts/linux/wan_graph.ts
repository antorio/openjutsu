// Prints a Wan swap as the app submits it (lib/comfy.ts submitWan), with a video and a picture already in ComfyUI's input
// folder, as the body of ComfyUI's POST /prompt. The Linux CI hands it to ComfyUI, whose own validation then checks every
// node, input name, link type and value against the installed ComfyUI and packs. Run it from the repository:
//
//   node --experimental-strip-types scripts/linux/wan_graph.ts <video> <picture> <seconds> <width> <height>
import { loadGraph } from "../../lib/comfy.ts";
import { buildWan, WAN_NODES } from "../../lib/wan.ts";

const [video, picture, seconds, width, height] = process.argv.slice(2);
if (!video || !picture || !(Number(seconds) > 0) || !(Number(width) > 0) || !(Number(height) > 0)) {
  console.error("Usage: node --experimental-strip-types scripts/linux/wan_graph.ts <video> <picture> <seconds> <width> <height>");
  process.exit(2);
}
const graph = buildWan(await loadGraph("wan"), { target: "person", margin: "normal", resolution: "480p", relight: true, seed: 0 },
  { width: Number(width), height: Number(height) }, { start: 0, length: Number(seconds) });
graph[WAN_NODES.video].inputs.video = video;
graph[WAN_NODES.picture].inputs.image = picture;
process.stdout.write(JSON.stringify({ prompt: graph }));
