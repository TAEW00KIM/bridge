#!/usr/bin/env python3
"""Late frames in the logs of ios/App/FrameLog.swift: ios-frames.py <files...>. The first 1.5 s (launch) are left out."""
import pathlib, sys
for name in sys.argv[1:]:
    late, frames, end = [], 0, 0
    for line in pathlib.Path(name).read_text().splitlines():
        p = line.split()
        end = int(p[0])
        if end < 1500 or p[1] == "note": continue
        if p[1] == "frames": frames += int(p[2])
        else: late.append((int(p[1]), int(p[2]), end))
    over = lambda ms: sum(g > ms for g, _, _ in late)
    print(f"{pathlib.Path(name).stem:8} {end/1000:5.1f}s  frames {frames}  late>34ms {over(34)}  >50ms {over(50)}  >100ms {over(100)}  max {max((g for g,_,_ in late), default=0)}ms  stalled {sum(g-17 for g,_,_ in late if g>34)}ms  worst (gap, main CPU, at) {sorted(late, reverse=True)[:4]}")
