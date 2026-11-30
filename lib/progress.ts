import { isLink, type ApiGraph } from "./simple.ts";

export type NodeInfo = { title: string; classType: string; clip: number | null };

// Each clip after the first is a GraphBuilder expansion of the clip loop, which prefixes the
// node ids with "<parent>.<call>.<graph>." and renames Loop End to "Recurse":
// "64" (clip 1), "70.0.0.64" (clip 2), "70.0.0.Recurse.0.0.64" (clip 3). A Wan job numbers its windows the same way.
export function nodeDescriber(graph: ApiGraph) {
  const loopStart = Object.keys(graph).find((id) => graph[id].class_type === "MiniMaxH3ChainLoopStart");
  const loopEnd = Object.keys(graph).find((id) => graph[id].class_type === "MiniMaxH3ChainLoopEnd");
  const children = new Map<string, string[]>();
  for (const [id, node] of Object.entries(graph)) {
    for (const value of Object.values(node.inputs)) {
      if (isLink(value)) children.set(value[0], [...(children.get(value[0]) ?? []), id]);
    }
  }
  const downstream = (root: string) => {
    const seen = new Set([root]);
    const stack = [root];
    while (stack.length) for (const child of children.get(stack.pop()!) ?? []) if (!seen.has(child)) seen.add(child), stack.push(child);
    return seen;
  };
  const afterLoop = loopEnd ? downstream(loopEnd) : new Set<string>();
  if (loopEnd) afterLoop.delete(loopEnd);
  const inLoop = new Set(loopStart ? [...downstream(loopStart)].filter((id) => !afterLoop.has(id)) : []);

  return (nodeId: string | null): NodeInfo | null => {
    if (!nodeId) return null;
    const parts = nodeId.split(".");
    const base = parts.at(-1) === "Recurse" && loopEnd ? loopEnd : parts.at(-1)!;
    // A Wan job's windows (lib/wan.ts): w<window>_<name>, made from the file's w1_<name>. The window is the "clip".
    const windowed = /^w(\d+)_(.+)$/.exec(base);
    const node = graph[base] ?? (windowed ? graph[`w1_${windowed[2]}`] : undefined);
    if (!node) return null;
    return {
      title: node._meta?.title ?? node.class_type,
      classType: node.class_type,
      clip: windowed ? Number(windowed[1]) : inLoop.has(base) ? 1 + Math.floor((parts.length - 1) / 3) : null,
    };
  };
}

// What the progress view shows: the node, its step, and how many sampler runs have started so far (Fix faces samples
// its chunks one after another in the same node).
export type LiveProgress = NodeInfo & { step: number | null; steps: number | null; pass: number };

// Folds one progress frame into the last view; the event stream on the page and lib/live.ts on the server share it.
export function nextProgress(last: LiveProgress | null, node: NodeInfo, step: number | null, steps: number | null): LiveProgress {
  const again = node.classType === "SamplerCustomAdvanced" && (last?.classType !== "SamplerCustomAdvanced" || (step ?? 0) < (last.step ?? 0));
  return { ...node, step, steps, pass: (last?.pass ?? 0) + (again ? 1 : 0) };
}
