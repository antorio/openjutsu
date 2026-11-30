import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isResumeOutput, nameRunByInputs, parseResume, resumeAfterSavedClips } from "../lib/resume.ts";
import type { ApiGraph } from "../lib/simple.ts";

const CHAINS = ["simple", "advanced", "advanced_maxq", "montage", "object"];
const load = (name: string): ApiGraph => JSON.parse(readFileSync(new URL(`../workflows/${name}.api.json`, import.meta.url), "utf8"));
const only = (g: ApiGraph, type: string) => {
  const nodes = Object.values(g).filter((node) => node.class_type === type);
  assert.equal(nodes.length, 1, type);
  return nodes[0];
};

test("every chain's Loop Start starts where the resume node says, which gets Loop Start's plan and soundtrack", () => {
  for (const name of CHAINS) {
    const graph = load(name);
    const before = structuredClone(only(graph, "MiniMaxH3ChainLoopStart").inputs);
    resumeAfterSavedClips(graph);
    const start = only(graph, "MiniMaxH3ChainLoopStart");
    assert.deepEqual(start.inputs, { ...before, start_clip: ["resume_point", 0] }, name);
    assert.deepEqual(graph.resume_point, {
      class_type: "OpenjutsuResumePoint", inputs: { plan: before.plan, source_timeline: before.source_timeline }, _meta: { title: "Start after the clips an earlier run saved" },
    }, name);
  }
});

test("a chain's run name names its whole graph and its files, in order", async () => {
  const folder = await mkdtemp(join(tmpdir(), "openjutsu-resume-"));
  const [video, picture, other] = ["video", "picture", "other"].map((name) => join(folder, name));
  await Promise.all([writeFile(video, "video bytes"), writeFile(picture, "picture bytes"), writeFile(other, "other bytes")]);
  const named = async (change: (graph: ApiGraph) => void, files = [video, picture]) => {
    const graph = load("simple");
    change(graph);
    await nameRunByInputs(graph, files);
    const plan = only(graph, "MiniMaxH3ChainPlanModern").inputs;
    assert.deepEqual(plan.run_name, ["inputs_run_name", 0]);
    assert.deepEqual(graph.inputs_run_name.inputs.string_a, ["11", 3]);
    const name = String(graph.inputs_run_name.inputs.string_b);
    assert.match(String(plan.generation_fingerprint), new RegExp(`^openjutsu-inputs:${name.slice(1)}[0-9a-f]{52}$`));
    return name;
  };
  const base = await named(() => {});
  assert.match(base, /^_[0-9a-f]{12}$/);
  assert.equal(await named(() => {}), base, "the same inputs, the same name");
  // Key order does not matter; a value the Swap Plan does not hash, another file, or another order does.
  assert.equal(await named((g) => { g["42"].inputs = Object.fromEntries(Object.entries(g["42"].inputs).reverse()); }), base);
  assert.notEqual(await named((g) => { g["42"].inputs.expand = 60; }), base);
  assert.notEqual(await named(() => {}, [video, other]), base);
  assert.notEqual(await named(() => {}, [picture, video]), base);
});

test("the resume node's answer is read only from its own file, and only when it makes sense", () => {
  assert.ok(isResumeOutput({ name: "openjutsu_resume_00012_.json", content_type: "application/json" }));
  assert.ok(!isResumeOutput({ name: "h3_montage_people_00001_.json", content_type: "application/json" }));
  assert.ok(!isResumeOutput({ name: "openjutsu_resume_00001_.json", content_type: "image/png" }));
  assert.deepEqual(parseResume({ start_clip: 6, clips: 7, reason: "clips 1-5 were saved by an earlier run" }), { startClip: 6, clips: 7 });
  for (const bad of [null, {}, { start_clip: 0, clips: 7 }, { start_clip: 8, clips: 7 }, { start_clip: "6", clips: 7 }, { start_clip: 1.5, clips: 7 }]) assert.equal(parseResume(bad), null);
});
