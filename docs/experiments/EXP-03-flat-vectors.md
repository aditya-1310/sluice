# EXP-03: All semantic-cache vectors in one flat typed array

Date: 2026-12-14
Branch: `exp-03-flat-vectors`
Base commit: `cd4a45b`

## Hypothesis

`VectorIndex` keeps one `Float32Array` per stored vector, so a search follows a pointer per vector and the
vectors are scattered across the heap. Putting them back to back in one typed array should let the scan read
memory in order and the JIT drop a bounds and type check per vector. Expected: a search over many vectors
noticeably faster, perhaps by a fifth, growing with the number of vectors.

## Change

One `Float32Array` holding every vector, grown by doubling up to the capacity. The first vector fixes the
length; a vector of another length is no longer stored (before, it was stored but never compared).

## Method

Same machine and procedure as EXP-01: `bench/run-micro-ab.sh m6-base exp-03-flat-vectors vector results/exp-03`,
35 runs per side. Random 384-dimension vectors, a threshold nothing reaches, so every vector is scanned.

## Result

Raw files: [results/exp-03/](../../results/exp-03/)

| case | runs | before | after | change | interval | p | verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 vectors | 35 / 35 | 621.61 | 653.25 | +5.1% | -12.35 to 70.69 | 0.001 | slower |
| 10,000 vectors | 35 / 35 | 5964.82 | 6062.08 | +1.6% | -207.75 to 219.41 | 0.019 | no clear difference |
| 50,000 vectors | 35 / 35 | 29745.01 | 30853.57 | +3.7% | -1389.75 to 3326.58 | 0.008 | slower |

Medians in microseconds per search.

## Verdict

Revert. The hypothesis was wrong: the flat array is not faster and is probably a few percent slower. The
per-vector arrays are allocated one after another and stay close in memory, so there was little scattering to
remove, and indexing with a running offset into one large array seems to cost the JIT more than the pointer
it saved. The scan's cost is the dot product itself: about 1.6 ns per multiply-add at every size. Making it
cheaper means doing less work per vector (smaller vectors, int8, or an approximate index), not laying the same
work out differently.
