"""Openjutsu's own ComfyUI nodes. scripts/linux/setup.sh links this folder into ComfyUI/custom_nodes; on another setup,
copy or link it there. Openjutsu adds these nodes to a job only when ComfyUI lists them."""
import json
import logging
import os
import sys

import comfy.model_management
import folder_paths
import nodes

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


NODE_CLASS_MAPPINGS = {"OpenjutsuResumePoint": OpenjutsuResumePoint}
NODE_DISPLAY_NAME_MAPPINGS = {"OpenjutsuResumePoint": "Openjutsu Resume Point"}
