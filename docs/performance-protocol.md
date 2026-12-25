# Performance measurement protocol

> **Read this when** running a live perf measurement, choosing an A/B validation run, or asking what evidence a perf claim still lacks.

Part of the [performance and resource limits](performance-measurements.md). The dated baselines and probes themselves live in [performance measurements](performance-measurements.md); the limits they are measured against are in [performance.md](performance.md).

## Measurement protocol for the live run

The static audit defines what the numbers must confirm. Launch with `--js-flags="--expose-gc"`; sample
`process.memoryUsage()` (main, via `--inspect`) and `Get-Process FineVibe` working set (PowerShell, 60 s
cadence, per-process rows) plus heap snapshots. Scenarios: **S1** 10 idle tabs → expect ≈ +0.2–0.4 MB/tab
renderer, flat main; **S2** a ~100 MB output burst → renderer plateaus at scrollback capacity, main heap must
not scale with the burst; **S3** 1 h idle with 10 live PTYs → growth < 5 MB/h (a linear rise implicates the 2
s pollers' per-file maps, `lastMtimes` first); **S4** open 50 sessions and close all → retained
`Terminal`/`TranscriptSyncEntry`/reader counts return to baseline; **S5** state seeded with 5,000 history rows
→ time one persist, < 250 ms; **S6** export a session with a ≥50 MB `.events` sidecar → the main heap
transient stays at chunk size, because the sidecar is streamed into the zip. Record CSVs
and snapshots under `bench/memory/<date>/`. Pass criteria: S3 < 5 MB/h, S4 within 10% of baseline, per-tab
renderer cost within 2× the 240 KB estimate, S5 < 250 ms.

## A/B validation gate for performance improvements (owner requirement, 2026-12-06)

Every performance improvement is validated by A/B testing before it counts as landed.
An improvement without this evidence is **UNVERIFIED**, not done - and UNVERIFIED work
doest not reach a changelog, a release note or a closed audit row.

The method, in order:

1. **Interleave, never sequence.** Alternate baseline and candidate runs within one
   session. Measuring all of A then all of B lets machine drift, thermal state and
   background load masquerade as an effect; on a shared box that error is larger than
   most of the effects worth chasing.
2. **Discard warmup.** The first run of at least three is thrown away - JIT tiering,
   file caches and the OS cache all bias it.
3. **Report median and spread**, never a mean of one sample. Min-max or IQR. A single
   number with no spread is not evidence.
4. **The difference must exceed the spread.** If the candidate's median beats the
   baseline's but the two ranges overlap, the result is UNVERIFIED. This is the rule
   that killed a compact-versus-pretty `JSON.stringify` saving during the 2026-12-06
   audit: it sat inside a 2.48-5.92 ms spread. Measure the quantity the user sees,
   too: the same audit dismissed CSS concatenation on ~6.7 ms of main-process work,
   and first paint later improved by about 150 ms.
5. **Name the machine state.** On the audit host Windows `LoadPercentage` and
   `Get-Counter '\Processor(_Total)\% Processor Time'` both read a flat 100 and are
   worthless; per-process `TotalProcessorTime` deltas are the only usable signal.
   Say what else was running, and if a sibling process contaminated the window, say
   that too rather than reporting the number as clean.
6. **Record the command and the run count** with every number, so the next person can
   re-take it instead of trusting it.

What counts as a validated pair: a before/after measurement of the same quantity, on
the same machine, with the same argv or scenario, by the method above. A code-reading
estimate, a bundle-size delta and a passing unit test all FAIL this gate - they
establish a mechanism, not a speedup. The S1-S6 protocol above supplies the scenarios;
this section supplies the comparison rule.

## Evidence and open measurement

Automated tests cover repeated search beyond the memory-cache budget, shared indexing/cancellation, growing
diff files, split UTF-8 event records, oversized events, navigation within a 200,000-line file, and
directory-cache invalidation.

The boot timeline, the perf sampler and the bundle budget are covered by
`src/main/boot-timing.test.ts` and `scripts/build-renderer.mjs` (the build fails
over budget); the write path they exercise is covered by
`src/renderer/state/persist-engine.ts` + `src/renderer/state.test.ts`.
The persist throttle (`ffcd283`) is covered by `src/renderer/state.test.ts`. Measurement note: mutations
inside one 200 ms window coalesce to a single serialize + IPC (the first mutation is written on the next
frame), so S5-style persist timing counts one persist per burst, not per mutation; a mutation that follows a
write by less than 200 ms waits for the rest of the window.

Still needed: run the measurement protocol above (S1–S6) in a packaged app, plus packaged preview/navigation
checks and sustained terminal-output profiling. Passing unit tests does not establish a speedup percentage or
complete the broader Pi/OMP integration audit.
