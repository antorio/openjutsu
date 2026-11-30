"""Where a Context Loop chain picks up again after an earlier run stopped. Apart from __init__.py, which needs ComfyUI,
so the choice can be tested on its own."""
import os


def resume_point(chain, plan, source_timeline=None):
    """(clip to start at, clips in the plan, why).

    chain is the chain_nodes module of ComfyUI-MiniMaxH3-Context-Loop. A run saves each finished clip under its run
    name, and Loop Start continues from them only when its start_clip is above 1. The answer is the latest clip whose
    saved predecessors pass the preflight Loop Start runs with that start_clip (plan history, files, checkpoint hashes,
    source soundtrack), so Loop Start accepts it; 1 when none does. When every clip is saved, the last one is made
    again, so the run still ends in a video.
    """
    total = len(plan["shots"])
    prepared, report = chain._preflight_chain(plan, source_timeline=source_timeline, start_clip=1)
    if not report["ok"]:
        return 1, total, "the plan does not pass preflight: " + chain._preflight_failure_text(report)
    saved = 0
    while saved < total and os.path.isfile(chain._artifact_paths(prepared, saved + 1)["metadata"]):
        saved += 1
    if not saved:
        return 1, total, "no saved clips"
    refused = ""
    for start in range(min(saved + 1, total), 1, -1):
        _, report = chain._preflight_chain(plan, source_timeline=source_timeline, start_clip=start, verify_resume_history=True,
                                           artifact_verification=chain._ResumeArtifactVerification())
        if report["ok"]:
            return start, total, "clips 1-%d were saved by an earlier run" % (start - 1)
        refused = refused or chain._preflight_failure_text(report)
    return 1, total, "the saved clips do not fit this run: " + refused
