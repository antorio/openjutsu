#!/usr/bin/env python3
"""Which clip resume_point picks, against a stand-in for Context Loop. Needs nothing but Python: python3 test_resume_choice.py"""
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from resume import resume_point  # noqa: E402


class Chain:
    """Saved clips are files in a folder; preflight passes for the start clips in `accepts`."""

    def __init__(self, folder, saved, accepts, plan_ok=True):
        self.folder, self.accepts, self.plan_ok, self.asked = folder, accepts, plan_ok, []
        for clip in saved:
            open(os.path.join(folder, "clip_%04d.json" % clip), "w").close()

    def _preflight_chain(self, plan, source_timeline=None, start_clip=1, verify_resume_history=True, artifact_verification=None):
        self.asked.append(start_clip)
        ok = self.plan_ok if start_clip == 1 else start_clip in self.accepts
        return dict(plan, prepared=True), {"ok": ok, "summary": "refused %d" % start_clip}

    def _preflight_failure_text(self, report):
        return report["summary"]

    def _artifact_paths(self, plan, index):
        assert plan.get("prepared"), "saved clips are looked up in the plan preflight prepared"
        return {"metadata": os.path.join(self.folder, "clip_%04d.json" % index)}

    class _ResumeArtifactVerification:
        pass


def pick(saved, accepts, clips=7, plan_ok=True):
    with tempfile.TemporaryDirectory() as folder:
        chain = Chain(folder, saved, accepts, plan_ok)
        start, total, why = resume_point(chain, {"shots": [{}] * clips})
        assert total == clips
        return start, why, chain.asked[1:]


def main():
    assert pick([], set()) == (1, "no saved clips", [])
    # Clips 1-5 saved: clip 6, checked once.
    assert pick([1, 2, 3, 4, 5], {6}) == (6, "clips 1-5 were saved by an earlier run", [6])
    # Only the saved prefix counts: clip 3 is missing, so clips 4 and 5 cannot be used.
    assert pick([1, 2, 4, 5], {3, 6})[0] == 3
    # Every clip saved: the last one is made again, so the run still ends in a video.
    assert pick(range(1, 8), {7})[:2] == (7, "clips 1-6 were saved by an earlier run")
    # A refused predecessor: the latest clip Loop Start accepts, then 1, with the first refusal as the reason.
    assert pick([1, 2, 3, 4, 5], {4}) == (4, "clips 1-3 were saved by an earlier run", [6, 5, 4])
    assert pick([1, 2], set()) == (1, "the saved clips do not fit this run: refused 3", [3, 2])
    # A plan that fails preflight even from clip 1: start at 1 and let Loop Start report it.
    assert pick([1, 2], {3}, plan_ok=False)[0] == 1
    print("resume choice: 7 cases passed")


if __name__ == "__main__":
    main()
