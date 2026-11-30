"""Openjutsu's own ComfyUI nodes. scripts/linux/setup.sh links this folder into ComfyUI/custom_nodes; on another setup,
copy or link it there. Chain jobs get the Resume Point only when ComfyUI lists it; Wan jobs need the Main Person Mask."""
import json
import logging
import os
import sys

import comfy.model_management
import folder_paths
import nodes

from .main_person import main_tracks
from .resume import resume_point

# The app finds this file among a job's outputs by its name (RESUME_FILE in lib/resume.ts).
RESUME_FILE = "openjutsu_resume"


def context_loop():
    """ComfyUI-MiniMaxH3-Context-Loop's chain_nodes module, under whatever name ComfyUI imported it."""
    start = nodes.NODE_CLASS_MAPPINGS.get("MiniMaxH3ChainLoopStart")
    module = sys.modules.get(start.__module__) if start else None
    if module is None:
        raise RuntimeError("ComfyUI-MiniMaxH3-Context-Loop is not loaded")
    return module


class OpenjutsuResumePoint:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "plan": ("H3_CHAIN_PLAN", {"tooltip": "The plan Loop Start gets."}),
            },
            "optional": {
                "source_timeline": ("H3_SOURCE_TIMELINE", {"tooltip": "The source timeline Loop Start gets, so the saved clips are checked against the same soundtrack."}),
            },
        }

    RETURN_TYPES = ("INT",)
    RETURN_NAMES = ("start_clip",)
    OUTPUT_TOOLTIPS = ("Connect to Loop Start's start_clip.",)
    FUNCTION = "find"
    CATEGORY = "conditioning/minimax/context_loop"
    DESCRIPTION = ("The clip a chain starts at: right after the clips an earlier run with the same run name saved, when Loop Start "
                   "accepts them, otherwise 1. Also saves the answer as a small JSON file, so the app can number the clips.")

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")  # the saved clips change between runs, so never reuse an earlier answer

    def find(self, plan, source_timeline=None):
        try:
            start, total, why = resume_point(context_loop(), plan, source_timeline)
        except comfy.model_management.InterruptProcessingException:
            raise
        except Exception as error:
            # For example a Context Loop whose internals changed: start over, as Loop Start does on its own.
            start, total, why = 1, len(plan["shots"]), "could not check the saved clips (%s: %s)" % (type(error).__name__, error)
            logging.warning("[Openjutsu] %s", why)
        logging.info("[Openjutsu] %s: starting at clip %d of %d; %s", plan.get("run_name"), start, total, why)
        folder, name, counter, subfolder, _ = folder_paths.get_save_image_path(RESUME_FILE, folder_paths.get_temp_directory())
        filename = "%s_%05d_.json" % (name, counter)
        with open(os.path.join(folder, filename), "w") as handle:
            json.dump({"start_clip": start, "clips": total, "reason": why}, handle)
        return {"ui": {"files": [{"filename": filename, "subfolder": subfolder, "type": "temp"}]}, "result": (start,)}


def oneclick_swap():
    """comfyui-h3-oneclick-swap's module, under whatever name ComfyUI imported it, for its person_mask."""
    people = nodes.NODE_CLASS_MAPPINGS.get("H3PeopleMask")
    module = sys.modules.get(people.__module__) if people else None
    if module is None or not hasattr(module, "person_mask"):
        raise RuntimeError("comfyui-h3-oneclick-swap is not loaded")
    return module


class OpenjutsuMainPersonMask:
    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "track_data": ("SAM3_TRACK_DATA",),
                "headroom": ("FLOAT", {"default": 0.1, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "Extra mask above the person, as a share of their height."}),
                "hold_frames": ("INT", {"default": 2, "min": 0, "max": 24, "tooltip": "The mask also covers the person this many frames before and after, so a quick dip does not shrink it."}),
                "overlap": ("FLOAT", {"default": 0.1, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "Share of a later track's frames that may also have an earlier pick on screen."}),
            },
        }

    RETURN_TYPES = ("MASK",)
    RETURN_NAMES = ("mask",)
    FUNCTION = "build"
    CATEGORY = "conditioning/minimax/context_loop"
    DESCRIPTION = ("The main person of a whole video part: the largest SAM 3 track, and every other track on screen mostly while "
                   "none of theirs is (the same person found again after SAM lost them), each with headroom like H3 People Mask.")

    def build(self, track_data, headroom, hold_frames, overlap):
        import torch
        import torch.nn.functional as F
        from comfy.ldm.sam3.tracker import unpack_masks

        h, w = track_data["orig_size"]
        packed = track_data["packed_masks"]
        if packed is None:
            return (torch.zeros(track_data["n_frames"], h, w, device=comfy.model_management.intermediate_device()),)
        n = packed.shape[0]
        swap = oneclick_swap()
        counts = swap.BIT_COUNTS.to(packed.device)
        per_frame = [counts[packed[:, i].int()].flatten(1).sum(1) for i in range(packed.shape[1])]
        present = [(area > 0).nonzero().flatten().tolist() for area in per_frame]
        picked = main_tracks(present, [int(area.sum()) for area in per_frame], overlap)
        union = None
        for i in picked:
            # Only the frames this track is in, plus the hold either side, as H3 People Mask does.
            a, b = max(0, present[i][0] - hold_frames), min(n, present[i][-1] + 1 + hold_frames)
            person, _ = swap.person_mask(unpack_masks(packed[a:b, i]).float(), headroom, hold_frames)
            if union is None:
                union = torch.zeros(n, *person.shape[1:], dtype=torch.bool, device=person.device)
            union[a:b] |= person
        if union is None:
            logging.warning("[Openjutsu] SAM 3 found nobody to replace in these %d frames", n)
            return (torch.zeros(n, h, w, device=comfy.model_management.intermediate_device()),)
        empty = int((~union.flatten(1).any(1)).sum())
        logging.info("[Openjutsu] main person: tracks %s of %d; no one to replace in %d of %d frames", picked, packed.shape[1], empty, n)
        mask = union.float() if union.shape[1:] == (h, w) else F.interpolate(union.float()[:, None], size=(h, w), mode="bilinear")[:, 0]
        return (mask,)


NODE_CLASS_MAPPINGS = {"OpenjutsuResumePoint": OpenjutsuResumePoint, "OpenjutsuMainPersonMask": OpenjutsuMainPersonMask}
NODE_DISPLAY_NAME_MAPPINGS = {"OpenjutsuResumePoint": "Openjutsu Resume Point", "OpenjutsuMainPersonMask": "Openjutsu Main Person Mask"}
