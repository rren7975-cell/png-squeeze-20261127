# png-squeeze-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/rren7975-cell/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/rren7975-cell/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze 1280×720 screenshots into the smallest lossless PNG. A single `main.ts`
(Node 22, standard library only) reads all 8 instances of a set from
`/input/<id>/image.png` and writes the re-encoded PNGs to
`/output/<id>/image.png`, deterministically and inside the 60-second wall
(~50 s on the practice set).

## How it works

1. **Colour-type reduction.** Each image is analysed for its exact colour set:
   a palette (≤256 colours, transparent entries first) when possible, otherwise
   grey / grey+alpha / RGB / RGBA, with a single transparent colour keyed via
   `tRNS` when the image allows it.
2. **Per-row filter search.** Candidate forms are screened by zlib level 6 over
   fixed filters, minimum-sum, and a brute-force per-row choice (each row's five
   filters compressed with the preceding 32 KiB as dictionary); the smallest wins.
3. **Zopfli-style optimal-parsing DEFLATE, written from scratch in TypeScript.**
   Hash-chain LZ77 match search (plus explicit row-repeat candidates, which are
   the dominant matches in screenshots), a shortest-path parse under iterated
   dynamic-Huffman bit costs (two passes; the second pass prices symbols with
   the per-block Huffman lengths its own blocks will use and relaxes every
   length of the longest match), length-limited Huffman codes built by
   package-merge, and 512 KiB dynamic-Huffman blocks. All work is bounded by
   fixed counts — never by the wall clock — so two runs produce identical bytes.

## Practice-set result

Scored with the kit's own checker on the practice set: **763,377** (all 8
instances exact). Per-instance bytes vs the scale: i001 10,855 (0.801×),
i002 47,022 (0.854×), i003 96,320 (0.893×), i004 98,429 (0.891×),
i005 14,719 (0.788×), i006 164,953 (0.890×), i007 55,940 (0.870×),
i008 22,839 (0.852×). That clears the 760,000 floor but sits below the
790,000 top-5 level — the remaining gap is match-search depth that a pure-JS
encoder cannot afford inside 60 seconds.

## Run it

```sh
node main.ts   # reads /input, writes /output
```

Local test on the practice set (from the kit directory):

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

No network, no clock or environment reads (beyond the input/output directory
convention above), no dependencies beyond Node's built-in modules.
