# Inventory navigation benchmark

The workload uses Inventory's Blade views, real forms, per-session seed data and CSP middleware. It compares browser navigation with the released GyosJS 0.5.6 CSP runtime and the anchor-navigation candidate at private core commit `adc1275`. Inventory starts at `5586e83`. The benchmark creates its own local PHP server and migrates a fresh temporary SQLite database. Each sample starts a new browser context. Production assets and the demo dependency pin stay in place.

## Decision

Prioritize stale preloads on a new visit after a successful boosted mutation. At Stocktake, hover Products, move away, save a change from 0 to 1, then activate Products using Enter. The independent server response and a reload both returned 1 in every run. Native showed 1 immediately in 3/3 runs. Gyos 0.5.6 and the candidate each showed 0 in 3/3 runs. Each boosted run sent one list GET before the save and zero at activation. This path never pressed Back.

For the next core milestone, test discarding pre-mutation preloads after a successful non-GET, including redirect-after-POST. Cover an in-flight preload finishing after invalidation, and an older aborted preload cleaning up while a newer preload exists at the same URL. During an ordinary hover and visit with no intervening mutation the list should still require one GET. Keep history restoration policy a separate decision. The benchmark exercises mutations observed by the booster in the same page session.

The second priority is the redundant hover GET. A fix should cover a retained trigger in a partial swap and a replacement nav link at the same pointer position. Also test a deliberate later hover, query changes and genuine revisits. The fixture supplies no measured case for a global invalidation graph or a streaming rewrite.

## Preload fix verification

We repeated the Stocktake save and Products visit with the same Laravel routes and fresh SQLite sessions. The runtime candidate in core commit `6fcca26` showed 1 immediately in all three runs, with one Products GET at activation. The 0.5.6 control showed 0 in all three runs and made zero Products GETs at activation. Native showed 1 in all three runs. Each test verified the saved number independently against server-rendered HTML. [Verification samples and runtime hashes](benchmark-results/preload-mutation-fixed.json)

## Results

Measured on 2026-12-05 with Chrome 158.0.8127.108, Windows, Intel i5-10210U, PHP 8.4.3 and Node 25.9.0. Each cell is median / nearest-rank p95 in milliseconds over five samples. At this sample size p95 is the slowest observation. Native in the hover column waits only for hover and click. It has no Gyos preload.

| Profile | Runtime | First Products visit | Repeat | After hover | Back after save |
|---|---|---:|---:|---:|---:|
| local | native | 430 / 928 | 354 / 537 | 462 / 528 | 134 / 186 |
| local | 0.5.6 | 818 / 949 | 817 / 885 | 444 / 455 | 80 / 127 |
| local | candidate | 815 / 960 | 776 / 818 | 443 / 443 | 102 / 104 |
| constrained | native | 619 / 850 | 644 / 746 | 611 / 918 | 798 / 895 |
| constrained | 0.5.6 | 1114 / 1341 | 1007 / 1351 | 693 / 802 | 473 / 800 |
| constrained | candidate | 1131 / 1371 | 973 / 1156 | 624 / 688 | 677 / 749 |

The click-to-visible gain from a completed preload also exists in the released runtime. The two Gyos builds have similar local medians. These five runs per group give no basis for attributing a speedup to the candidate. On the constrained profile, the candidate took a median 204 ms from the before-swap hook to the after-navigation hook on the first visit and 126 ms after hover. Those hooks include DOM commit, scripts and mount. Inventory uses an inner outlet swap here.

**History.** Back showed 13 units after Laravel confirmed 14 in all 30 samples, without a new Products GET. The native control reported a persisted pageshow in all 10 returns, consistent with browser back/forward cache. Both Gyos builds restored the list without a persisted pageshow. The fixture ended at scroll Y=0. Focus ended on a link for native and on the body for Gyos, so this run does not establish restoration of a scrolled list or of the exact focused control. The Back column measures the whole traversal to the list, which can span multiple history entries after the redirect.

**Hover.** All 20 boosted hover-then-click Products visits recorded two Products GETs. Quick view as shipped made one GET in all 30 samples. In the controlled partial-swap probe, both Gyos builds recorded two mouseovers and two GETs to the same URL in all 20 samples. The router deduplicates pending preloads and consumes the entry on visit. A later mouseover can therefore start another preload. The standalone probe changes the trigger and modal visibility only for this experiment.

**Long session.** After 30 distinct list URLs, native made four page requests on ten Back operations. Both Gyos builds made zero. Current-page JS heap after collection grew by about 0.58 MiB for 0.5.6 and 0.54 MiB for the candidate. The native figure spans different documents. This run cannot set a cache size limit.

**Inventory fallback observation.** With the app module disabled at 1280 x 900, the unmounted fixed scratchpad covered the first Save stocktake button during the pilot. Keyboard submission worked. All measured modes use the keyboard for this submission.

Raw timing samples, hook durations, hover events, Back outcomes, heap readings and bundle hashes are in [navigation.json](benchmark-results/navigation.json). The independent save-and-visit observations are in [preload-mutation.json](benchmark-results/preload-mutation.json).

## Reproduce

The original comparison used the 0.5.6 dependency. To reproduce those results, use Inventory commit `745d3e7` and the core commit listed above.

Install Inventory's Composer and npm dependencies, create its local Laravel environment, and run `npm run build`. Install the core checkout's dependencies and build its current `dist` too. Use Node 22+ and local Chrome. Set `PHP_BINARY` if the desired PHP 8.3+ executable is outside PATH. Close Inventory's Vite development server before measuring. Run the following from the Inventory root.

```sh
node scripts/benchmark-navigation.mjs ../Gyosjs test-results/navigation.json
```

For the separate freshness probe, set `BENCH_PROBE=mutation` and choose another output file. In PowerShell, run the following commands.

```powershell
$env:BENCH_PROBE = 'mutation'
$env:BENCH_SAMPLES = '3'
node scripts/benchmark-navigation.mjs ../Gyosjs test-results/preload-mutation.json
Remove-Item Env:BENCH_PROBE
Remove-Item Env:BENCH_SAMPLES
```

To check only the currently installed release against the Stocktake regression, build Inventory first and run the following from its root. This runs one browser session against the Vite production bundle and checks the saved stock plus the two Products GETs on opposite sides of the save.

```powershell
$env:BENCH_PROBE = 'installed-mutation'
node scripts/benchmark-navigation.mjs
Remove-Item Env:BENCH_PROBE
```

## What the measurements cover

- **Products visit.** Start at Stocktake. Open Products by keyboard, return to Stocktake and revisit. For the third visit hover the Products link, wait for the opt-in preload response when available, then click. The click clock starts at activation. The endpoint is the first animation frame at which the first SSR card exists at the Products URL and its computed opacity reaches 0.95. This includes Inventory's reveal animation. It measures neither first network byte nor full-page startup. The native control serves an empty app module and the same CSS. Other JavaScript, including the measurement probe, can still run.
- **Requests.** Count HTML GETs to the list from before activation (or before hover) until 300 ms after the visibility threshold. Record the ordinary, unmodified Quick view activation separately. The extra partial-swap probe deliberately adds `g-preload` to Quick view and hides the modal container so the pointer stays on the retained trigger. Record matching mouseover events and requests through 750 ms after commit.
- **Stock freshness.** Select one seeded product present on both screens. Submit a one-unit increase with the keyboard and wait for the Laravel success message. Independently fetch same-session SSR detail HTML to verify the saved quantity. Read the product card after traversing history back to Products and count new list GETs. Native Quick view opens a fragment document and uses Back; boosted Quick view opens a modal and retains the current history entry.
- **Long session.** Visit 30 distinct query URLs for the same list, then traverse ten entries backwards. Sample current-page JS heap after forced garbage collection before and after the visits. This single pair per mode cannot isolate snapshot bytes or establish a leak.
- **Timing controls.** Run the three modes sequentially, rotating the first mode each repetition. Start a fresh context for each mode, profile and repetition. Both Gyos bundles use the same application entry and Vite build settings. The constrained profile adds 80 ms CDP network latency and 4x CPU slowdown, with unrestricted bandwidth. Assets and the browser process can warm over the run. The first Products visit is cold within each context. Stocktake has already loaded the app. A warmed preload trades work before the click for a shorter click path.
