#!/bin/sh
# The station's test files of one slice, I/N (scripts/check.sh's station-tests, CI's check-station), dealt by what
# each costs a runner: the long files at their seconds below, the longest first whatever order the list says them in,
# then every other file at one, each onto the slice with the least so far (the lowest among equals). A file named here
# and gone is skipped; one grown long is added.
# Seconds are CI's own (Linux x64, four files at a time as run-files.mjs runs them): each file's median over several
# runs, a run's seconds first divided by how slow its runner was (1.5 times between runners). The model files with four
# workers each (core_weighted, LOCK_FORK_WORKERS=4) count 1.15 times theirs, for what their workers take from the files
# beside them. A file at 5 or more runs in a process of its own (run-files.mjs), whose `[timing]` lines name each run's
# files off this list by more than twice.
# Last measured 2026-12-24, in eight slices with the Node station's own tests beside these. What stayed when they went
# is less than one such slice held; two slices keep the five largest models from all running at once.
# Run in station/.
s=${1:-0/1}
case "$s" in
  *[!/0-9]*|*/*/*|/*|*/) echo "station-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2; exit 2 ;;
  */*) ;;
  *) echo "station-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2; exit 2 ;;
esac
i=${s%/*} n=${s#*/}
if [ "$n" -lt 1 ] || [ "$i" -ge "$n" ]; then
  echo "station-slice.sh: invalid slice '$s' (expected I/N with 0 <= I < N)" >&2
  exit 2
fi
core_weighted="test/rules-fork.test.ts test/rules-fork-person-a.test.ts test/lock-roster4.test.ts test/rules-fork-person-c.test.ts test/rules-fork-person-b.test.ts test/lock-fork-choice.test.ts test/lock-roster.test.ts"
long="test/rules-fork.test.ts:46 test/lock-roster4.test.ts:25 test/scale-reads.test.ts:20"
long="$long test/rules-fork-person-c.test.ts:19 test/rules-fork-person-a.test.ts:18 test/rules-fork-person-b.test.ts:17"
long="$long test/lock-fork-choice.test.ts:13 test/lock-roster.test.ts:7 test/w10-0-station-pion-guards.test.ts:7"
long="$long test/pion-refusal-calls.test.ts:5 test/rules-lock.test.ts:2"
ls test/*.test.ts | awk -v i="$i" -v n="$n" -v long="$long" '
  function put(f, c,   g, b) { b = 0; for (g = 1; g < n; g++) if (load[g] < load[b]) b = g; load[b] += c; if (b == i) print f }
  BEGIN { k = split(long, l, " ") }
  { have[$0] = 1; all[NR] = $0 }
  END {
    for (j = 1; j <= k; j++) { split(l[j], q, ":"); want[q[1]] = 1; if (q[1] in have) { m++; lf[m] = q[1]; lc[m] = q[2] + 0 } }
    # (the longest first, by name among equals, whatever order the list says them in: one added at its end is still
    # dealt in its place)
    for (a = 2; a <= m; a++) {
      f = lf[a]; c = lc[a]
      for (b = a - 1; b >= 1 && (lc[b] < c || (lc[b] == c && lf[b] > f)); b--) { lf[b + 1] = lf[b]; lc[b + 1] = lc[b] }
      lf[b + 1] = f; lc[b + 1] = c
    }
    for (j = 1; j <= m; j++) put(lf[j], lc[j])
    for (r = 1; r <= NR; r++) if (!(all[r] in want)) put(all[r], 1)
  }'
