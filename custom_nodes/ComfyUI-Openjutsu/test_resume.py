#!/usr/bin/env python3
"""The Openjutsu Resume Point node against the real ComfyUI and Context Loop, on the CPU. The Linux CI runs it.

Usage: COMFYUI_PATH=<ComfyUI folder> python3 test_resume.py
Context Loop comes from <ComfyUI>/custom_nodes/ComfyUI-MiniMaxH3-Context-Loop. Clips are saved into a temporary
output folder the way Context Loop's own CPU smoke test saves them (tests/_chain_smoke_test.py), without a model.
"""
import importlib.util
import json
import os
import pathlib
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
COMFY = pathlib.Path(os.environ["COMFYUI_PATH"]).resolve()
LOOP = COMFY / "custom_nodes" / "ComfyUI-MiniMaxH3-Context-Loop"

sys.path.insert(0, str(COMFY))
sys.argv = [sys.argv[0], "--cpu"]
import comfy.options  # noqa: E402

comfy.options.enable_args_parsing()
import folder_paths  # noqa: E402
import nodes  # noqa: E402
import torch  # noqa: E402


def load(name, folder):
    spec = importlib.util.spec_from_file_location(name, folder / "__init__.py", submodule_search_locations=[str(folder)])
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


loop = load("context_loop_under_test", LOOP)
chain = sys.modules["context_loop_under_test.chain_nodes"]
nodes.NODE_CLASS_MAPPINGS.update(loop.NODE_CLASS_MAPPINGS)
openjutsu = load("openjutsu_under_test", HERE)
resume_point = sys.modules["openjutsu_under_test.resume"].resume_point


# The generation fingerprint the app gives every chain job (lib/resume.ts): a digest of its graph and files.
INPUTS = "openjutsu-inputs:" + "ab" * 32


def plan(run_name, fingerprint=INPUTS):
    # Two clips of 5 frames, the second repeating 1 frame of the first: the plan of Context Loop's smoke test.
    shots = [{"id": "one", "prompt": "first", "length": 5, "seed": 1}, {"id": "two", "prompt": "second", "length": 5, "seed": 2}]
    return chain._normalize_plan(json.dumps({"shots": shots}), run_name, 32, 32, 1, "video", "head", "disabled", "source_track", 1, 1, 2, 1, 30,
                                 fingerprint)


def audio(frames, changed=False):
    waveform = torch.zeros((1, 2, round(frames / 24 * 8000)))
    if changed:
        waveform[..., 0] = 1.0
    return {"waveform": waveform, "sample_rate": 8000}


def timeline(changed=False):
    return chain._make_source_timeline(source_audio=audio(9, changed))


def latent():
    return {"samples": [torch.zeros((1, 16, 1, 2, 2)), torch.zeros((1, 32, 2, 9))]}


def save(chain_plan, clip):
    """Run one clip through Loop Start, Current Clip and Segment Save, as the loop does after sampling."""
    state = chain.MiniMaxH3ChainLoopStart().start(chain_plan, clip, source_timeline=timeline())[1]
    state = chain.MiniMaxH3ChainCurrent().current(state)["result"][0]
    frames = 5 if clip == 1 else 4  # clip 2's repeated frame is trimmed before saving
    chain.MiniMaxH3ChainSegmentSave().save(state, torch.zeros((frames, 32, 32, 3)), latent(), audio(frames))


def main():
    with tempfile.TemporaryDirectory(prefix="openjutsu-resume-") as folder:
        folder_paths.set_output_directory(folder)
        folder_paths.set_temp_directory(os.path.join(folder, "temp"))
        run = plan("openjutsu_resume_test")

        start, total, why = resume_point(chain, run, timeline())
        assert (start, total, why) == (1, 2, "no saved clips"), why

        save(run, 1)
        start, total, why = resume_point(chain, run, timeline())
        assert (start, total) == (2, 2), why
        state = chain.MiniMaxH3ChainLoopStart().start(run, start, source_timeline=timeline())[1]
        assert state["index"] == 2 and state["resumed_from"] == 1, state["index"]
        print("resume point: clip 1 saved, so clip 2, which Loop Start accepts")

        start, _, why = resume_point(chain, run, timeline(changed=True))
        assert start == 1 and why.startswith("the saved clips do not fit this run"), why
        assert resume_point(chain, plan("openjutsu_other_run"), timeline())[0] == 1
        start, _, why = resume_point(chain, plan("openjutsu_resume_test", INPUTS.replace("ab", "cd")), timeline())
        assert start == 1 and "generation_fingerprint" in why, why
        print("resume point: another soundtrack, run name or generation fingerprint starts over")

        save(run, 2)
        start, _, why = resume_point(chain, run, timeline())
        assert start == 2, why
        print("resume point: every clip saved, so the last one again")

        result = openjutsu.OpenjutsuResumePoint().find(run, timeline())
        assert result["result"] == (2,), result["result"]
        saved = result["ui"]["files"][0]
        assert saved["type"] == "temp" and saved["filename"].startswith(openjutsu.RESUME_FILE + "_"), saved
        with open(os.path.join(folder_paths.get_temp_directory(), saved["subfolder"], saved["filename"])) as handle:
            answer = json.load(handle)
        assert (answer["start_clip"], answer["clips"]) == (2, 2), answer
        print("resume node: finds Context Loop among ComfyUI's nodes and saves its answer for the app")


if __name__ == "__main__":
    main()
