#!/usr/bin/env python3
"""Tests the main person choice (main_person.py) with plain Python. With COMFYUI_PATH set, as the Linux CI does, it also
runs the Openjutsu Main Person Mask node on the CPU with ComfyUI and comfyui-h3-oneclick-swap.

Usage: python3 test_main_person.py      or      COMFYUI_PATH=<ComfyUI folder> python3 test_main_person.py
"""
import importlib.util
import os
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("main_person", HERE / "main_person.py")
main_person = importlib.util.module_from_spec(spec)
spec.loader.exec_module(main_person)
main_tracks = main_person.main_tracks

frames = lambda a, b: list(range(a, b))


def choice():
    assert main_tracks([], []) == []
    assert main_tracks([[], frames(0, 5)], [0, 50]) == [1]
    # SAM lost the person at frame 300 and found them again as track 2; track 1 is someone beside them all along.
    assert main_tracks([frames(0, 300), frames(0, 480), frames(298, 480)], [300 * 100, 480 * 60, 182 * 100]) == [0, 2]
    # Found again with a few frames of both on screen: more than 10% of the new track's frames is someone else.
    assert main_tracks([frames(0, 300), frames(270, 480)], [300 * 100, 210 * 100]) == [0]
    assert main_tracks([frames(0, 300), frames(270, 480)], [300 * 100, 210 * 100], overlap=0.2) == [0, 1]
    # A small figure far away in a shot the main person is not in stays as it is.
    assert main_tracks([frames(0, 300), frames(300, 480)], [300 * 100, 180 * 5]) == [0]
    # The largest first, whatever order SAM numbered them in.
    assert main_tracks([frames(300, 480), frames(0, 300)], [180 * 90, 300 * 100]) == [1, 0]
    print("main person choice: 7 cases passed")


def node():
    comfy_path = pathlib.Path(os.environ["COMFYUI_PATH"]).resolve()
    sys.path.insert(0, str(comfy_path))
    sys.argv = [sys.argv[0], "--cpu"]
    import comfy.options

    comfy.options.enable_args_parsing()
    import nodes
    import torch
    from comfy.ldm.sam3.tracker import pack_masks

    def load(name, folder):
        spec = importlib.util.spec_from_file_location(name, folder / "__init__.py", submodule_search_locations=[str(folder)])
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
        return module

    swap = load("oneclick_swap_under_test", comfy_path / "custom_nodes" / "comfyui-h3-oneclick-swap")
    nodes.NODE_CLASS_MAPPINGS.update(swap.NODE_CLASS_MAPPINGS)
    openjutsu = load("openjutsu_main_person_under_test", HERE)

    # 12 frames of 32x64: person A in frames 0-6 on the left, B beside them in every frame, A again (track 2) from frame 7.
    masks = torch.zeros(12, 3, 32, 64)
    masks[0:7, 0, 8:30, 4:20] = 1
    masks[:, 1, 20:30, 40:44] = 1
    masks[7:12, 2, 8:30, 6:22] = 1
    data = {"packed_masks": pack_masks(masks), "orig_size": (32, 64), "n_frames": 12}
    (mask,) = openjutsu.OpenjutsuMainPersonMask().build(data, headroom=0.1, hold_frames=0, overlap=0.1)
    assert mask.shape == (12, 32, 64), mask.shape
    assert all(mask[i, 8:30, 10].all() for i in range(12)), "the main person is masked in every frame"
    assert not mask[:, 20:30, 40:44].any(), "the person beside them stays"
    assert mask[0, 6, 10] and not mask[0, 4, 10], "headroom of a tenth of their height above the head"
    (mask,) = openjutsu.OpenjutsuMainPersonMask().build({"packed_masks": None, "orig_size": (32, 64), "n_frames": 5}, 0.1, 2, 0.1)
    assert mask.shape == (5, 32, 64) and not mask.any()
    print("main person mask: the person found again is masked too, the one beside them is not")


if __name__ == "__main__":
    choice()
    if os.environ.get("COMFYUI_PATH"):
        node()
