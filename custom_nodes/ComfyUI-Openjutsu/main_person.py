"""Which SAM 3 tracks are the main person of a whole video part. No ComfyUI or torch here, so it can be tested alone.

H3 People Mask with max_people=1 keeps the one track with the largest area. A Context Loop clip is a few seconds, but
Wan 2.2 Animate masks the whole part at once, and SAM 3 sometimes loses a person and finds them again as a new track
(after a cut, a turn, someone walking past). Keeping one track then leaves the rest of the part unswapped. So the
largest track is the main person, and so is every other track that is on screen mostly while none of theirs is, and
is not much smaller: the same person found again, or the main person of a shot they are not in.
"""


def main_tracks(present, areas, overlap=0.1, min_size=0.1):
    """Indices of the tracks that make up the main person, the largest first.

    present: per track, the frames it is on screen in. areas: per track, its mask pixels over all frames.
    overlap: the share of a track's frames that may also have an earlier pick on screen (a few frames of both, while
    SAM finds the person again). min_size: its pixels per frame against the largest track's, below which it is left out
    (someone far away in a shot without the main person).
    """
    order = sorted((i for i, area in enumerate(areas) if area > 0 and present[i]), key=lambda i: -areas[i])
    if not order:
        return []
    main = order[0]
    main_size = areas[main] / len(present[main])
    picked, covered = [main], set(present[main])
    for i in order[1:]:
        frames = set(present[i])
        if areas[i] / len(frames) < min_size * main_size:
            continue
        if len(frames & covered) <= overlap * len(frames):
            picked.append(i)
            covered |= frames
    return picked
