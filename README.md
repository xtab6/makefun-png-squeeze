# makefun-png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/xtab6/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/xtab6/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze 1280×720 RGBA screenshots into the smallest lossless PNG. One
program answers all 8 instances of a set in one run: it decodes each stored
PNG, picks the smallest exact representation per image — palette (≤256
colours, in count / luminance / lex order), grey, grey+alpha, RGB or RGBA,
with a tRNS key when the image is all-opaque except one transparent value —
then screens per-row filters (fixed, minimum-sum, fewest-pairs, and
per-row brute force weighed by a level-4 deflate over the preceding 32 KiB),
and writes the winner with zlib level 9. Deterministic: no clock, no
randomness, fixed tie-breaks. Node built-ins only.

## Run it

```sh
node main.ts
```

It reads `/input/<id>/image.png` and writes `/output/<id>/image.png`
(`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the paths, as the
kit's starter does). 60 seconds wall for the whole set of 8.

## License

MIT — see `LICENSE`.
