[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/fkresna45/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/fkresna45/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze — v4

Built for the [Make.fun bounty "Squeeze screenshots into the smallest PNG, 27 November 2026"](https://make.fun/bounty/png-squeeze-01-run-20261127).

One pure Node 22 program (`main.ts`, no installs) that losslessly re-encodes
1280x720 RGBA screenshots into the smallest valid PNG it can: it tries the
colour forms that can hold each image exactly (palette when it has at most
256 colours, grey / grey+alpha when every pixel is grey, RGB when it is
opaque or a single transparent value can be keyed by tRNS, RGBA otherwise),
picks each form's filters by screening (fixed, minimum-sum and fewest-pairs
weighed by real deflate), then writes the winner with an optimal-parsing
(zopfli-style) deflate implemented here from RFC 1951 — optimal parse over
all match lengths with optimal Huffman lengths, hash-chain longest-match
finder — falling back to zlib level 9 per instance when that is smaller.

    MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts

It reads `/input/<id>/image.png` for each instance and writes
`/output/<id>/image.png`, creating the output directories itself. The work
per image is fixed (no clock, no randomness), so two runs write
byte-identical files.

Practice set (official scorer): **718,806** with per-row brute-force filter
screening; the submitted v4 drops that screening step to fit the 60 s wall
and scores **715,081** locally (v1 scored 703,453).
