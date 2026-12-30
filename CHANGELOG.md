# Changelog

All notable changes to TradeAgent IV are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [6.1.46] — 2026-12-30

### Fixed — bundle final-pass repair

Dec 30 19:30 bundle: Gemini 503/time caps and emergency failures left the final Gemini pass to return only 2 sections with 12s unspent and no repair path. The free router is capped tighter when Gemini rescue is eligible, the final pass reserves a repair slice when budget allows, and an invalid/incomplete final draft gets one exact validator repair. Validator, chain order and cron patterns unchanged.

## [6.1.43] — 2026-12-21

### Fixed — bundle AI budget: capped emergency models, Gemini second pass

Dec 21 19:30 bundle: Gemini 3.5 Flash-Lite 503 (transient capacity) twice, Gemini 3.6 aborted at its cap, Groq unkeyed, Nemotron HTTP 400, Gemma HTTP 429 — then `openrouter/free`, as last model, inherited all 63.8s remaining and aborted at the wall. Every emergency model is now capped (Groq/Nemotron/Gemma/free shares), and after fast fallback failures the chain loops back to Gemini for a second pass (plus a final pass on the slice a capped free router leaves) when Google's failure was transient 503 — never after a Google 429 or geo-block. OpenRouter error reports now keep the upstream provider name/code behind a bare "Provider returned error". Chain order, validator and cron patterns unchanged.

## [6.1.42] — 2026-12-16

### Fixed — Event Flash AI budget

Flash gets 60s with no Gemini 503 retry, 12s Google caps and 36s reserved; fallback models share the time actually remaining instead of ~2s fixed-reserve caps, and 429/503 providers are skipped for later flashes in the same tick. Chain, validator and cron patterns unchanged.

## [6.1.41] — 2026-12-15

### Fixed — flagship retry eligibility and diagnostics

Only a validator-rejected draft bans its producer on the flagship retry; timed-out and truncated fallbacks stay eligible in the remaining budget, a 429 is remembered for the slot and not retried, and flagship diagnostics persist to KV on success and failure. Cron patterns are unchanged.

## [6.1.39] — 2026-12-15

### Fixed — Persian numeric units, AI time allocation and tidy admin reports

The 11:30 Tehran bundle rejected 70.72 although KV volume was exactly $70.72B: Persian thousand/million/billion/trillion units now scale like English units, prompts require verbatim DATA figures, and repairs must delete bracketed ungrounded numbers. Gemini 3.6 and emergency models can use budget left by fast failures instead of fixed 18/9/5s caps. Admin reports show a compact job/time/outcome/cause summary with exact context in a Telegram expandable blockquote. Cron patterns are unchanged.

## [6.1.38] — 2026-12-15

### Fixed — ambiguous Telegram send timeouts are truthful

The 08:00 Tehran price snapshot reported a bare 15s timeout, but the Rich post had landed as channel message 14258 and the macro calendar followed as 14259. Non-idempotent Telegram sends now get 30s, errors name the exact Telegram method, and a timeout/network/5xx is marked ambiguous, never retried, dedup-stamped and recorded as `unknown` instead of a definite failure. Cron patterns are unchanged.

## [6.1.37] — 2026-12-14

### Added — Macro Watch/Event Flash enabled on verified actuals

The CAD CPI actual (YoY 2.4%, MoM -0.6%) landed in KV evidence on 2026-12-14 and matched Reuters exactly, so past high-impact ShowMyTrades actuals now flow through the cache to the watcher instead of being stripped; a pre-actuals cache is refetched but remains the labelled last-good fallback. Enabling is baselined: actuals already printed on the first enabled tick are marked, never flashed, and a stale calendar is never acted on. Flashes stay high-impact only, within three hours of the print (including across Tehran midnight), deduplicated in `watch:markers`, and leave a 30-day product record with message ids or the exact error. Cron patterns are unchanged.

## [6.1.36] — 2026-12-13

### Fixed — live news near-duplicate amount shape

News dedup now reads every dollar amount in a headline and normalizes K/M/B/T with thousand/million/billion/trillion, so the Dec 13 exploit pair (`$9.86M` versus a second amount of `$9.9 million`) deduplicates. The existing safeguard stays: amount matching only merges headlines that are both hack/exploit/breach/drain stories. Exact live and negative regressions added; crons unchanged.

## [6.1.35] — 2026-12-13

### Fixed — macro calendar replaced and complete current audit

ForexFactory's undocumented feed was intermittent from the Worker, had no last-good cache or stored HTTP status, and carried no actual field. The calendar now uses the documented free/keyless ShowMyTrades public API (14 days, all impacts, attribution on the post), adapted to the existing Tehran-day macro shape. A KV cache serves ticks for an hour, a labelled last-good calendar may be used for at most 18 hours after a source failure, and exact HTTP/network/parse errors are stored in KV and shown in the precise admin skip report. Actuals are stripped from public state: high-impact prints are recorded only as KV evidence, and Macro Watch/Event Flash stay dormant until one real actual is verified live. Cron patterns are unchanged.


The same-day complete audit also fixes the Fear & Greed cache (CoinGecko revises intraday; `fng:today` now follows the revision and a gap never presents an older value as yesterday), empty/backwards or already-triggered flagship scenarios (including honest NONE when no far-side bound exists), Tehran macro times and K/M/B/T grounding, and custom AI grounding without the legacy format trap. Dead price APIs no longer kill macro/trending; 4xx and optional-source retries no longer burn the subrequest budget; derivatives failures are negative-cached; news keeps a 36-hour last-good merge with near-duplicate detection; dedup locks renew and stamp completion; webhooks acknowledge immediately with an update-id guard; every dedup product leaves a 30-day KV run record. Null market data never renders as zero/flat, OI deltas require a recent previous state, weekly follow-through can be ungraded, cancelled macro events are not resurrected, classic calendar/movers/resend/Send All/alert outcomes are truthful, and OpenRouter completion preserves later-model reserve.

## [6.1.34] — 2026-12-12

### Fixed — completion audit: fresh evidence, durable runs, truthful delivery

- News is dated, at most 36 hours old, deduplicated, age-labelled and reserves watchlist slots; a bounded present-price guard rejects stale direct BTC price claims in the flagship verdict/overview/drivers while exempting scenarios, explicitly past claims, non-price figures (OI/volume/supply/flows/cap) and M/B/T amounts. Invalidation is derived deterministically from the base case and real range bounds; with no sparkline, scenario levels are deterministically NONE in prompt and validator. Scenario levels/sides, exactly three drivers, distinct headline topic sets, Persian digits and ordered non-empty Persian labels are enforced; funding/stablecoin precision and RV7d naming are aligned.
- Every AI provider boundary records provider, exact model, mode, timestamps, duration, outcome and errors; results carry calls and the actually accepted winning call. Flagship history keeps 60 entries with both attempts, validated/send-failed/send-partial/sent/dedup outcomes, draft length, message id and format. Standard bundle AI is numerically grounded and repaired through the same validator path.
- Missing data stays null/`—` instead of zero or F&G 50; price sources require BTC and enough valid coins; categories and redundant charts/fetches are removed, derivatives share one promise, body reads time out, DeFi requires both stablecoin legs, weekly calls are mature and date-keyed, futures/movers omit empty or excluded rows, and macro-null skips the calendar without stopping the spike poll.
- Telegram sends do not retry deterministic or ambiguous non-idempotent failures, honour one 429 `retry_after` within 10s (longer is surfaced, never retried early), fall back from Rich on any definite 400, split classic HTML at 4096 with partial chunks recorded and dedup-stamped, escape model HTML, self-heal stickers and delete definite-failure orphans. Dedup locks are read with tokens, post-send bookkeeping cannot erase a live post, manual/panel/admin outcomes distinguish sent/dedup/no post/unknown, Send All returns real posts without a fake race, and price/alert failures do not kill dispatch.
- Private AI is private-chat-only with per-user/global public cooldowns and flagship repair; custom prompts expire and recheck admin/non-empty; config writes are truthful; Resend uses one fresh Rich payload with age; macro markers save per event and poll failures notify; detailed settings are admin-only.

External limits remain honest: Deribit may be unreachable from the Worker, macro actuals/ETF exact flows are not invented, Groq is optional, and webhook-secret configuration remains an owner step (the bot does not fail closed before that configuration exists). Cron patterns are unchanged.

## [6.1.33] — 2026-12-12

### Fixed — every admin failure report identifies its exact run

The 11:30 bundle notice could only be attributed to v6.1.31 by its old Workers AI timeout signature: it carried no time, version or job. One shared report format now covers scheduled and manual AI, flagship validation, cron dispatch/top-level and bundle failures, macro watcher/event flash, Trending/Futures/Movers no-data, sticker skips, send-all partial failures and admin webhook/HTTP failures. Each report names version, job, cron pattern or manual trigger, scheduled slot when one exists, started/finished timestamps with seconds in Asia/Tehran plus UTC ISO, duration and channel outcome. AI reports add the timed provider/model call sequence (initial, retry, repair, completion and emergency labels), clean HTTP/timeout status, validation errors, rejected draft source/length/preview, budget/remaining time and whether emergency fallback ran. Provider text is HTML-escaped, credential-shaped values and URL queries are redacted, nested provider JSON is reduced to its real message, and one message stays within Telegram length. Strict validation, Gemini-first architecture and cron patterns are unchanged.

## [6.1.32] — 2026-12-12

### Fixed — Gemini finishes the job; fallbacks are emergency-only

Owner review of seven recent failure notices showed the old chain was the problem: one Gemini 503 or invalid draft immediately spent the slot on Workers AI Qwen3.8-27B (live timeouts at 15s/16s/25s) and slow free OpenRouter models, while an invalid Gemini draft could even ban Gemini from the flagship retry. Gemini 3.5 Flash-Lite now gets spaced retries for 429/5xx/timeout capacity failures and up to two targeted repairs carrying the exact validator errors and rejected draft; Gemini 3.6 follows with one repair. Only then does a reserved emergency net (Groq when keyed, Nemotron, Gemma, free router) run. Workers AI is removed from the critical path, 429 no longer trips a five-minute circuit, output caps match the products (2048 raw / 4096 legacy), per-step body-stall signals and strict grounding/structure validation stay, and failure notices label every Gemini call. Cron patterns unchanged.

## [6.1.31] — 2026-12-11

### Fixed — per-step caps now bound the body read, reserves actually hold

The Dec 11 21:00 flagship landed (msg 13997, attempt 2 Gemini) with every Round 6 table fix live — OI $5.09B single-$, Realized vol 7d 104.2, Stablecoins 7d +0.26%, two news drivers (Fed/dollar macro + Goldman ETF) — but attempt 1 again listed only three failures: Gemini 503, Workers AI 16s timeout, Nemotron aborted at the wall. Steps 5-6 still never ran. Two holes in v6.1.30: (1) `fetchWithTimeout` clears its internal timer when headers arrive, so a stalled body ran to the chain wall; (2) the OpenRouter reserve was dropped on the last model of a call, which for the single-model Nemotron call meant no reserve at all. Now every step carries a per-step AbortSignal (chain wall + step cap) that stays wired through the body read, and the OpenRouter reserve is caps-after-this-model plus reserve-after-the-call. Regression test: Nemotron headers-then-stall is cut at its cap and Gemma still runs inside one attempt.

## [6.1.30] — 2026-12-11

### Fixed — Round 6: chain exhaustion, '$$' OI, DVOL/stablecoins '—', thin benchmarks

Root-cause checkup first (KV `flagship:lastRejected`/`scen:records`, live state history): Dec 8 and Dec 9 21:00 posts DID land (21:02/21:01 scenario records); Dec 10 both flagship slots are missing, and Dec 11 13:00 attempt 1 repeated the exact three failures (Gemini 3.5-flash-lite 503 "high demand", Workers AI 25s timeout, Nemotron aborted at the wall) before attempt 2's Gemini retry saved it.

- **Chain budget arithmetic starved steps 5–6.** Caps 15+25+18 = 58s against a 60s attempt meant Gemini 3.6, Gemma and openrouter/free never ran — the notice listed three failures because only three steps executed. Every step now leaves a reserve for the steps after it (12+16+10+7+9+7 ≈ 60; a fast 503 hands its seconds down via `remain()`). Workers AI cap 25s→16s and `max_tokens` 2048→1200: qwen3.8-27b timed out at both 15s and 25s on flagship prompts, so the cap bounds the damage instead of eating the attempt. The flagship retry now rotates past attempt 1's deterministic failures (Workers AI timeout, Nemotron abort) instead of re-running them; Gemini stays retryable (its 503 is transient — the Dec 11 save). Failure notices show 4+4 reasons, not 2+2. Chain order unchanged.
- **OI '$$5.39B'.** `rich.js` prefixed `$` to `fmt.vol()`, which already carries it. One `$` now.
- **DVOL '—'.** Deribit is dead from the Worker (null on every sampled Dec tick) and its two calls burned up to 6 subrequests/tick on retries. Now: one DVOL attempt, no ticker call (OI already comes from CoinGecko `/derivatives`), and a 7d realized-vol fallback computed from the BTC sparkline already fetched — labelled "Realized vol 7d", never fake DVOL.
- **Stablecoins 7d '—'.** The v6.1.11 CPU diet dropped the 435KB DefiLlama payload. Refilled cheaply: USDT+USDC (~96% of supply) `market_chart` market_caps from CoinGecko (~17KB each, one attempt) — for a $1 peg, market cap is the supply series.
- **Thin benchmark coverage.** Prompt now requires TWO distinct news drivers covering the day's benchmarks (macro event, ETF figure, named story) plus the 7d range bound in the price driver; validator enforces two news drivers when ≥4 topic words are shown (stricter, not looser); digest shows 8 headlines (was 6) and today's high-impact macro events; news keywords gain blackrock/goldman/fidelity/grayscale/streak. Macro calendar itself is still dead from the Worker (faireconomy null on sampled ticks) — headlines carry FOMC/CPI until a reachable calendar exists.

### Tests

- Rich flagship: single-$ OI, RV label/value, numeric stablecoins. State: stablecoin delta from USDT+USDC market_caps; realized-vol math; dead Deribit → RV7d + CoinGecko OI. Chain: Gemini 503 + Nemotron down still reaches Gemma in one attempt, failed sources tracked. Validator: one news driver no longer passes when ≥4 topics shown; Dec 6 draft now fails on the news rule plus the invalidation 50.

## [6.1.29] — 2026-12-06

### Fixed — Dec 6 13:00 flagship failed validation, no post at all (Round 5)

The 13:00 flagship died in attempt 1 and the retry never opened. Four separate root causes, each proven against the live evidence (KV `flagship:lastRejected` 13:03:33, the real 1981-char Nemotron draft, the real 13:00 state):

- **"ungrounded numbers: 50" was ONE number, not fifty.** The validator prints bad VALUES; the value happened to be 50, which read like a count. The single bad number was the invalidation threshold "Fear & Greed rises above 50" — the model invented the canonical F&G neutral boundary, which is not in the DATA corpus. Fix: the prompt now requires the INVALIDATION to cite a number or level FROM THE DATA block (EN + FA prompts), with the 50 example as the forbidden case; the error message is now bracketed (`ungrounded numbers: [50]`) so a value can never be misread as a count again. The rejected draft otherwise passed every Round 4 criterion.
- **Gemini "persian summary missing field سناریو".** The prompt required سناریو but never said all four labels are mandatory, and the validator's `.includes()` check missed Arabic-letter spellings (ي/ك vs ی/ک). Fix: the prompt now states all four labels are mandatory (draft rejected if any is missing) and to copy the labels exactly; the validator normalizes Arabic Yeh/Kaf/Alef Maksura to Persian before the field check and the `اتریش` typo check — judging content, not encoding.
- **Workers AI 15s timeout (Dec 5 AND Dec 6 13:00).** qwen3.8-27b is a reasoning model on a long prompt; 15s (cut by v6.1.24 from 25s) is too tight. Fix: the Workers AI step cap is back to 25s (the pre-v6.1.24 value), attempt 1 is 60s (15 + 25 + 18 = 58 fits; the retry keeps exactly 60s of the 120s budget).
- **Attempt 1 overran its 55s deadline by ≥60s, so the retry never opened.** Per-step caps are `min(cap, remain())`, but nothing bounded the chain as a whole. Fix: a chain-level hard wall — one AbortController + timer at the deadline in `getAIAnalysis`, threaded as a signal into `fetchWithTimeout` (which now combines an external signal with its internal timeout) and into the Gemini, Groq and OpenRouter steps including their completion callbacks (Workers AI needs none — its Promise.race already bounds it). The admin notice also no longer duplicates the attempt-1 reasons when no retry ran (the `reasons` array IS `firstReasons` then).

### Tests

- The real Dec 6 13:00 Nemotron draft + the real 13:00 state validate with exactly one error (`ungrounded numbers: [50]`), and pass once the invalidation cites a DATA level.
- Persian field check accepts an Arabic-Yeh spelling of سناریو; the ungrounded error prints bracketed values; the chain aborts a hanging fetch at its deadline; the failure-notice detail shows attempt-1 reasons once, not twice.

## [6.1.28] — 2026-12-05

### Fixed — Flagship analysis covers the day's news instead of generic price/fear/breadth (Dec 5 21:00 covered 0 of 8 benchmarks)

- **Prompt now grounds the flagship in the Headlines line.** OVERVIEW leads with the day's most important news event (name + number + what it means); at least one of the three DRIVERS must be a news event from the Headlines line; numbers are cited exactly as printed in the DATA (same rounding, never add precision); scenario Levels are 24h/7d range bounds, never the current price.
- **Validator enforces it (extended, not loosened).** A new news-driver rule (English only — Persian transliteration can't word-match): when the shown headlines carry topic words, at least one DRIVERS line must name one of them by stem match, with the error naming the topics so the retry can fix it. A new level rule (all languages): no scenario Level may equal the current BTC price (within 0.5%) unless it is a 24h/7d range bound. The Dec 5 21:00 draft (price-only drivers, BASE at $44,328 = the current price) is rejected by both.
- **News feed rebuilt so the stories actually reach the prompt.** `NEWS_KEEP` is now derived from `NEWS_TOPIC_WORDS` (bounded fragments — `\bwar\b` no longer matches "Payward", `\bsec\b` no longer matches "sector"), with new keywords `openai|anthropic|margins?|leverag|outflow|inflow|payroll|job\w*` (the OpenAI revenue-miss, Trump Media margin-call and leveraged-liquidation stories were invisible). `getNews` caps 2 headlines per topic and keeps 12 (was 8 freshest — one quantum cluster crowded out Metaplanet / payrolls / Nvidia); the prompt shows 6 headlines (was 4). RSS titles are HTML-entity decoded (`&#39;` → `'`). `newsTopic()` returns the canonical keeping word per headline (diversity-cap key); `newsTopics()` returns every matched word (validator).
- **Open Interest falls back to CoinGecko `/derivatives`.** `oiUsd = deribit?.oiUsd ?? futBtc?.openInterest ?? null` — Deribit is dead from the Worker while the CoinGecko row already served OI. Label is now venue-neutral "Open Interest" (was "Deribit OI"). DVOL stays '—' honestly: Deribit is its only source and there is no fallback.
- **Digest prints 1-decimal percentages, like the rich table.** A local `p1` helper in `stateDigest` covers the BTC/ETH line, Breadth Best/Weakest, derivatives funding + OI Δ and stablecoin Δ. `fmt.pct` is untouched (used by classic posts and flashes). The 2-decimal form (-27.15%) was being copied verbatim into the analysis prose.

### Known limits (not built in this round)

- The exact daily ETF flow figure is not in the free RSS feeds — the ETF *topic* now reaches the prompt via headlines, not the flow number.
- The standing 9th-test items (Tether/Strategy/Buffett/UNI) need a persistent watchlist mechanism, not RSS freshness.
- The macro calendar (ForexFactory) stays dead from the Worker (v6.1.25 status quo); payrolls reach the prompt only via RSS headlines.

## [6.1.27] — 2026-12-05

### Changed — Fear & Greed now comes from CoinGecko /global (owner-approved free switch, Dec 5)
- **CoinGecko `/global` is the F&G source; Alternative.me is fallback only.** CoinGecko officially added `fear_and_greed_index` to GET /global on all plans including free Demo (changelog 2026-10-28); the live field was verified twice (Dec 4: 12 extreme_fear; Dec 5: 15 extreme_fear, keyless). No Analyst purchase — the $82.53/mo plan and code APIBFCM26 are NOT used.
- **`getFearGreed(env, globalData)`:** when the caller passes its already-fetched `/global` response the field rides along with zero extra fetches (state build, daily, prices); otherwise one direct `/global` fetch. The free endpoint returns only today's value, so yesterday's comes from a two-slot KV cache (`fng:today` / `fng:yday`, rolled when the stored day differs, idempotent within a day). Both paths return the same `{data: [{value, value_classification, timestamp}, {value, value_classification}]}` shape, so all consumers (`buildDaily`, `buildFng`, `bot.js`, state `fearGreed.now/yday/label`) are untouched; CoinGecko sentiment snake_case maps to Title Case.
- **Expected, not a bug:** CoinGecko's F&G methodology differs from Alternative.me's, so the printed number WILL differ from what the channel printed before.
- **Regression guards.** Five new tests: field-in-globalData used with zero fetches; KV yesterday rollover + same-day idempotency; Alternative.me fallback when the field is absent everywhere; sentiment mapping; an end-to-end F&G post showing the CoinGecko value and the cached yesterday. Existing tests keep passing through the fallback (their fixtures carry no CoinGecko field, so yesterday stays 55 and the grounding corpus is unchanged).

## [6.1.26] — 2026-12-05

### Fixed — the Dec 5 13:00 flagship died on a truncated draft (owner order: fix it completely, architecture changes allowed)
- **Root cause — raw mode accepted a truncated draft as chain success.** `flagship:lastRejected` (ts 1796463154265, attempt 2) shows a 700-char Gemini draft ending mid-sentence ("2. Extreme sentiment — The Fear and", only VERDICT/OVERVIEW/DRIVERS present) with `finishReason` NOT `MAX_TOKENS`. Attempt 1 was Gemini 503 → Workers AI 15s timeout → a Nemotron draft the validator rejected (its record was overwritten by attempt 2's). Attempt 2's Gemini fragment passed the raw ≥100-char floor, so the chain returned it and never tried Workers AI / Groq / Nemotron / Gemma; the sender then rejected it and the 120s budget was gone. The non-flagship AI path never had this failure — it validates in-chain (`isValidAIResponse`), so a truncated draft falls through to the next provider.
- **The chain now validates flagship drafts in-flight and completes a truncated one with the same provider.** `getAIAnalysis` accepts `opts.validateDraft` (flagship only): each provider's draft is judged by the caller's validator; a draft that fails ONLY because its tail is missing (no terminal `===PERSIAN===`/`===INVALIDATION===` marker, no grounding/typo errors) gets ONE same-provider continuation call and the joined text is validated; anything else is a provider failure and the chain moves on. Without a validator the raw path is unchanged (flash/macro), and the legacy non-raw path is untouched.
- **Sender:** `sendChannelFlagship` passes its `validateFlagship`-based validator to both attempts; the retry prompt mentions a rejected draft only when one actually existed (with in-chain validation the retry runs only when attempt 1 returned nothing). When the chain returns nothing, the last in-chain validation failure (draft + errors) is kept for `flagship:lastRejected` and the admin notice instead of a bare "AI returned no result" — a slot that dies on validation still names the draft, its missing sections and the truncation cause.
- **Regression guards.** A chain unit test replays the truncated-Gemini shape and asserts the draft is completed in place (2 Gemini calls, joined draft validates, chain stops). An end-to-end flagship test replays the Dec 5 13:00 shape (Gemini 503 + Workers AI timeout + truncated Nemotron draft) and asserts the slot posts from attempt 1 with no admin notify. Validator strictness, chain order and cron patterns unchanged.

## [6.1.25] — 2026-12-04

### Fixed — the Dec 4 21:00 flagship died on the 50-subrequest cap (owner order: fix it completely tonight)
- **Root cause — a retry storm on a dead endpoint.** `flagship:lastRejected` (ts 1796405451803 = Dec 4 21:00:51 Tehran) shows all 6 providers × 2 attempts failed with "Too many subrequests by single Worker invocation" — no draft was ever produced. The CRON_PRICE tick builds one shared market state before the flagship AI step, and `getBinanceFutures` called `fapi.binance.com` (3 endpoints × 3 symbols × 3 retries = 27 fetches) even though fapi returns 451 (geo-block) from the Worker on every tick. With Deribit (6 fetches) and the macro calendar (3) also failing that tick, the state build had spent ~48 of the free plan's 50 subrequests before the AI step started. The 13:00 tick squeaked under; 21:00 did not. (v6.1.24 fixed the 13:00 causes — invented levels, starved retry, raw floats — but the AI step never got a single fetch through at 21:00, so none of that could help. The same storm also killed the bundle Futures post: 6 symbols × 9 attempts = 54 fetches in one invocation, past the cap before the CoinGecko fallback could run.)
- **`getBinanceFutures` no longer calls fapi at all.** Funding and OI come straight from the cached CoinGecko `/derivatives` row (one fetch per tick, shared by every symbol; proven live: funding 0.83% in the 21:00 state, OI $6.24B in the 19:32 AI post). L/S has no CoinGecko equivalent and stays null — it was null on every tick anyway, because fapi never answered. Pre-AI subrequests drop ~47 → ~20, leaving large headroom for the AI chain (≤12 fetches across both attempts) and retries.
- **Macro calendar: one attempt, not three.** `nfs.faireconomy.media` is dead from the Worker on (apparently) every tick (macro null in all sampled Dec 3–4 states); each retry burned a subrequest from the same budget. A null macro only drops the watcher + the macro section of the prompt, which is already the status quo.
- **Regression guards.** A new test replays the Dec 4 21:00 shape (Deribit + macro dead) and asserts the state build uses ≤ 25 fetches with zero fapi calls, and that funding still comes from CoinGecko; the futures test now asserts fapi is never fetched. Chain order, cron patterns and validator strictness unchanged.
- Tests: 81/81 green + 1 new (subrequest budget).

## [6.1.24] — 2026-12-04

### Fixed — flagship complete fix (owner order Dec 1: «fix ALL of it so no error remains»)
- **RC1 — validation rejections via invented scenario levels.** The validator's corpus already accepted the 24h/7d range bounds (`s._levels`), but `stateDigest` never printed them, so the model invented $48k (Dec 4 13:00, Nemotron draft rejected) and $63k (Dec 1 13:00). The digest now prints `Range 24h / Range 7d`, and the flagship prompt tells the model a Level is the current price, the 24h range or the 7d range. Validator strictness unchanged.
- **RC2 — retry starved by the shared 120s budget.** Attempt 1 ran ~115s on Dec 4 13:00 (every chain step near its cap), so the retry gate never opened. Attempt 1 is now capped at 55s, leaving ≥60s for the retry; Workers AI timeout 25s → 15s and `max_tokens` 4096 → 2048; the retry is wrapped in try/catch so a throwing retry still records `lastRejected` (attempt 2) and notifies instead of dying silently. The pre-flagship macro flash AI call is bounded to 45s (was the 90s default).
- **RC3 — unrounded numbers in the analysis.** `stateDigest` printed raw floats (`$1929621320598.61`, `-9.91412%`) which the model copied verbatim. All digest numbers now go through `fmt` (price/cap/vol/pct) with `—` for nulls instead of the literal `null`.
- **RC4 — Funding/Deribit OI/DVOL always '—'.** `fapi.binance.com` returns 451 from the Worker, so funding and OI were null on every tick. `getBinanceFutures` now falls back to CoinGecko `/derivatives` (free Demo, same key; Binance Futures rows carry `funding_rate` + `open_interest`), cached per tick — this also restores the bundle Futures post. Deribit ticker and volatility are fetched separately, so a failing volatility call no longer kills the OI (the parse itself was already correct: rows `[ts, open, high, low, close]`, close at index 4). DVOL has no CoinGecko equivalent and stays '—' if Deribit is unreachable.
- **RC5 — traceability holes.** `handleCron`'s outer catch now notifies the admin (a `getFreshState` throw used to die in `console.error` only). `dedupSend` stamps only on a truthy result — a failed flagship no longer blocks a manual retry for 10 min. `flagship:lastAttempt` is written at flagship start and on failure, not only on success.
- **RC6 — content.** `NEWS_KEEP` now covers Tether/USDT, Buffett/Berkshire, Strategy/Saylor, Uniswap/UNI, Nvidia/Huang, Bitwise, Fireblocks, Ripple/XRP, Metaplanet, Coinbase, Binance and quantum, so drivers can cite real news. The validator rejects drafts where BULL and BEAR share a level (Dec 3 + Dec 4: all three scenarios triggered at the current price) and any draft containing the Persian typo «اتریش».

## [6.1.21] — 2026-11-15

### Changed — Workers AI is now a live fallback in the AI chain
- **The `AI` binding is declared in `wrangler.toml`.** The Workers AI step (Qwen3 30B, `@cf/qwen/qwen3-30b-a3b-fp8`) has been in the chain since v6.1.6 as step 2, but the binding was never declared — `tryWorkersAI` returned null on every tick, so the chain silently skipped it and Nemotron was the first provider that actually answered. The model was verified callable on this account via the API before shipping. No chain order or model changed; the step simply goes live, and the first live proof will be the next AI post's model line showing Qwen.
- **Regression guard.** A test now asserts `wrangler.toml` declares both the `ALERTS_KV` KV binding and the `AI` binding — the v6.1.20 KV saga (a binding silently missing from the file for months) must not repeat for either binding.
- Tests: 68/68 green + 1 new (wrangler bindings declared).

## [6.1.20] — 2026-11-14

### Fixed — the sticker works even when the worker has no KV binding (root cause of the 19:30 bundle skips)
- **Root cause: the deployed worker has no `ALERTS_KV` binding.** The 19:30 bundle skipped the sticker twice with `skipped: no file_id` — and the code path proves why: with the v6.1.16 fallback in place, the only way `getStickerFileId` returns nothing is its `!env.ALERTS_KV` early return. `wrangler.toml` declares no `kv_namespaces` (the block was removed 2026-06-02 for public-repo hygiene), and dashboard-only bindings are wiped by the next Workers Builds deploy — wrangler.toml is the source of truth — so no deploy since has carried the binding. Every other store helper degrades gracefully without KV (dedup is bypassed, which also explains the 18:31 snapshot/movers doubles; cache/state/config fall back to defaults), which is why the missing binding went unnoticed for months. The sticker was the only loud symptom, misread until now as a Telegram lookup issue.
- **The sticker no longer needs KV.** `getStickerFileId` now runs the lookup + verified fallback with or without the binding; only the cache read/write still use KV. A worker without the binding sends the sticker (live first sticker, or the verified fallback) instead of skipping.
- **The skip notice names the KV state.** A skipped sticker now reports `(KV binding: missing)` when the binding is absent, so the next skip is diagnosable from the PV alone.
- **The binding is restored in this release.** The `[[kv_namespaces]]` block is back in `wrangler.toml` (owner-approved 2026-11-14) with the namespace id — dashboard-only does not stick, so the binding must live in the file for deploys to carry it. This also restores dedup, the AI cache, the circuit breakers, and the `flagship:lastRejected` record, so the next flagship failure is fully diagnosable instead of silent. (Repo rule 5 updated: the id is an identifier, not a credential — it grants no access without the Cloudflare login.)
- Tests: 67/67 green + 1 new (sticker sends without KV via the live first sticker; the no-KV fallback case in the v6.1.14 test updated; skip notice names the KV state).

## [6.1.19] — 2026-11-14

### Changed — short model names in AI posts, sticker before every AI analysis
- **Model name in the AI post is now the family name only.** The AI Daily line used to show the full provider label or model ID (`nvidia/nemotron-3-ultra-550b-a55b`, `Workers AI`, `Groq`, `openrouter/free`). `getShortModelName` now maps every source to its short family name — Gemini, Qwen, Llama, Nemotron, Gemma, ChatGPT, OpenRouter — and both AI builders (classic + rich) render it. No chain order or model changed; the internal provider labels used for failure notes and the v6.1.17 skip-rotation are untouched.
- **The sticker now always precedes an AI analysis.** It rides inside `sendChannelAI` and `sendChannelFlagship` (all paths: cron, bundle, send-all, manual, /admin) instead of the bundle/send-all opener, so the sticker lands right before the analysis it belongs to. It is sent only AFTER the analysis is ready — a failed analysis still stays fully silent (no orphan sticker, rule 1) — and a sticker failure never blocks the analysis; the admin is notified on a skip, keeping the v6.1.14 loudness.
- Also fixed: the worker root status line still listed the removed Gemini 3.8 Flash in the wrong chain order — it now shows the real v6.1.18 chain.
- Tests: 66/66 green (4 new: short-name mapping, AI builders show the short name, sticker precedes the flagship post, sticker failure never blocks the analysis but notifies).

## [6.1.18] — 2026-11-14

### Changed — Google's own API is now the chain's primary
- **Chain order (owner's call): Gemini direct first.** The GEMINI_API_KEY secret is registered, so Gemini 3.5 Flash-Lite direct is now step 1 and the chain falls back only when Google has no capacity (geo-block 400, 503, quota). Workers AI moves to step 2 as the same-platform anchor; Groq, Nemotron, Gemini 3.6, Gemma/free follow unchanged. No model added or removed, no acceptance logic changed.
- Honest note: in production today Gemini direct is still refused by Google (geo-block 400 from the worker's egress), so Nemotron remains the first provider that actually answers — the reorder changes what serves only once that block lifts or the Workers AI binding lands. The v6.1.17 guard + rotation still cover a bad Nemotron draft either way.
- Tests: 61/61 green + 1 new (Gemini-first; Workers AI anchor test updated for the new order).

## [6.1.17] — 2026-11-14

### Fixed — flagship reliability surgery (root cause, not a patch)
- **The 13:00 flagship on 2026-11-14 failed with a 62-char draft** (missing OVERVIEW/DRIVERS/WATCH) — the third distinct failure mode after truncation (v6.1.12) and an ungrounded number (v6.1.13). Root-cause review of the whole AI pipeline found three structural holes, all fixed here:
  1. **Degenerate output counted as SUCCESS.** Raw-mode acceptance was "any non-empty string", so a 62-char Nemotron stub stopped the chain before Gemma/free were ever tried — even though the codebase already defines "too short" as invalid. New shared floor `isRawDraftUsable` (≥100 chars — between the observed 62-char stub and the shortest legitimate raw output, a flash analysis) at every provider step: a stub is now a provider failure and the chain moves on. The failure note says exactly what happened (`too short (62 chars)`).
  2. **The retry re-ran the identical chain.** Same order, same first-live-provider, temperature 0.3 — the same failure mode reproduced (Nov 13: same cap, same number). `getAIAnalysis` now takes `skipSources`; the flagship retry skips the provider that produced the rejected draft, so attempt 2 is a different model, not a rerun.
  3. **The notice hid the cause.** It named no provider, showed no draft text, and the retry wiped attempt 1's failure reasons. The notice now leads with `source: <provider>`, `rejected draft: N chars` and a 120-char preview, keeps both attempts' reasons, and falls back to attempt 1's validation errors when the retry returns nothing.
- No model changed, no chain order changed, no new provider: Nemotron stays the first live step (Workers AI + Groq are still unbound dashboard steps), but a bad Nemotron draft now falls through to Gemma/free instead of poisoning the chain.
- Tests: 58/58 green + 3 new (62-char stub falls through to Gemma; skipSources rotation; end-to-end failure notice with source + preview + `too short (62 chars)`).

## [6.1.16] — 2026-11-14

### Fixed — sticker posts again via a verified fallback file_id
- **The 11:30 bundle on 2026-11-14 skipped the sticker again, now with the reason `(skipped: no file_id)`**: the fetch succeeded but returned zero stickers — while the set provably holds 1 sticker (verified live via the Bot API twice, and the repo's own `getStickerFileId` run against the real API returns it). Code, token, name and set are all proven fine; the worker's lookup sees zero stickers at bundle ticks for an unknown reason, and the worker log was unavailable. Fallback: when `getStickerSet` returns an empty set, use the live-verified file_id of the set's first sticker (📊) so the sticker posts instead of skipping. The fallback is deliberately NOT cached in KV — if the lookup ever recovers, the real first sticker is used and cached again. A file_id is a public content address (readable via `getStickerSet`), not a credential. If the sticker is ever removed from the set, the send fails loudly with `error: …`.
- Tests: 58/58 green (empty-set case now asserts the fallback sends).

## [6.1.15] — 2026-11-14

### Fixed — the sticker skip notice now carries the reason
- **The 03:30 bundle on 2026-11-14 skipped the sticker and the new v6.1.14 notice fired — but it only said `(skipped)`**: the set `TradeAgentIVstickers` was verified live to exist (1 sticker 📊), so the notice alone could not say why the worker's lookup returned nothing. `getStickerFileId` now rethrows a fetch failure instead of collapsing it to null, and `sendChannelSticker` returns distinct statuses (`sent` / `skipped: no file_id` / `skipped: no channel id` / `error: <Telegram message>`) — the bundle notice carries the reason, so the next skip self-diagnoses. /debug already try/catches the call, so it now reports the real error instead of 'No sticker cached'.
- Tests: 58/58 green (1 new: empty-set skip + failed fetch returns `error: …`).

## [6.1.14] — 2026-11-13

### Added — fixed daily hours for Trending / Volume / Daily; silent bundle skips are now loud
- **Trending, Volume and Daily had no cron at all** — they only posted when someone tapped the panel. A full-day channel audit on 2026-11-13 found zero auto posts for all three (Trending appeared once, 22:15, from a manual burst). They now ride the 30-min pattern, dispatched by Tehran clock (same 3 cron patterns, no new pattern): Trending 10:30 / 16:30 / 22:30, Volume 12:00 / 18:00, Daily 23:30.
- **The bundle delivered only 2 of its 4 products**: F&G and AI posted at all 3 bundle ticks, but Futures missed all 3 (Binance fapi returns no data) and Sticker missed all 3 (no file_id / send fails) — both died in `console.log` only, with no notice. Both are loud now: Futures notifies the admin when it has no data; `sendChannelSticker` returns its status (`sent` / `skipped` / `error: …`) and the bundle notifies the admin on anything but `sent`. The channel still never gets an error post — notices go to the admin PV only.
- **Replay finding**: the new Trending job also skipped silently on a CoinGecko-429 day (no Binance fallback for trending data), so it notifies the admin on no-data too. Volume and Daily fall back to Binance, so they post through a CG outage.
- Subrequest replay of the three new ticks (healthy CG + CG-429): 25–28 healthy, 33–42 on a CG-429 day — under the 50 cap (worst case 42 on the 23:30 Daily tick).
- Tests: 57/57 green (4 new: dispatch hours, futures/trending no-data notices, sticker status + bundle wiring).

## [6.1.13] — 2026-11-13

### Fixed — flagship validator rejected a faithful rounding as ungrounded
- **The 21:00 flagship on 2026-11-13 ran and produced a full draft (2,358 chars) but was rejected**: `ungrounded numbers: 1600000000` — a NEW failure mode, not truncation. The draft cited $1.6B; the validator only accepts a big value within 0.5% of the raw figure, while its [10, 100, 1000] rounding ladder cannot round at B/M scale — so a faithful rounding ($1.6B for $1.62B) was rejected, and the retry (told only the number) repeated it. Three gaps, all fixed:
  1. **2-significant-figure grounding**: `isGrounded` now also accepts a corpus value rounded to 2 significant figures ($1.6B for $1.62B, $150B for $146B). A far value ($1.6B for $1.71B) and wild inventions ($1.6B for an $85.5B TVL) are still rejected.
  2. **Headline figures ground the draft**: numbers from the headlines shown in the DATA block are now part of the grounding corpus — a draft citing them is grounded, not invented.
  3. **Prompt rule**: GROUND_RULES now says the DATA lists no per-coin market cap or 24h volume and to never cite one — the model was citing figures it was never shown.
- Note: the rejected draft itself lives only in KV (`flagship:lastRejected`) — Nova cannot read it (no CF access, no route exposes it); the fix covers all three mechanisms the $1.6B could have come from, so the next failure (if any) will show which one remains.
- Tests: 53/53 green (2 new grounding tests).

## [6.1.12] — 2026-11-13

### Fixed — flagship AI drafts truncated at the 4096-token cap
- **The 13:00 flagship on 2026-11-13 ran but its draft was rejected**: missing exactly the tail sections (INVALIDATION + PERSIAN) and the invalidation line, while the head (verdict, drivers, scenarios, grounded numbers) was fully valid — the signature of an output cut off at `max_tokens: 4096`. The retry hit the same cap and failed identically. (Same day, the diet worked: macro 08:00, brief 09:30 and movers 12:30 all landed for the first time in days — the silent-miss problem is fixed; this was the AI-output problem underneath it.)
- **Output ceiling raised 4096 → 8192** for Groq, OpenRouter and Gemini direct (all support >=8192 output tokens; Workers AI stays at 4096, the Qwen3-30B cap — and it is unbound in production anyway).
- **Truncation is now visible**: in raw mode a non-empty draft with `finish_reason: 'length'` (OpenRouter/Groq) or `finishReason: 'MAX_TOKENS'` (Gemini) records a `truncated at max_tokens` failure reason instead of passing silently.
- **The failure notice now carries the cause**: AI failure reasons + the rejected draft's length, and the full rejected draft is kept in KV (`flagship:lastRejected`, 7d TTL) with its errors and provider, so the next failure is diagnosable from the notice alone.
- Tests: 51/51 green (1 new: a truncated head-only draft via OpenRouter with `finish_reason: 'length'` posts nothing, notifies with 'truncated' + draft length, keeps the draft in KV, and asserts the 8192 request cap).

## [6.1.11] — 2026-11-12

### Fixed — CPU diet for the free-plan 10ms cron budget
- **The warm flagship tick measured ~14–19ms of CPU against the 10ms free-plan Cron Trigger budget** (docs + profiling, 2026-11-12) — price phase first (~4ms) so it always lands, the kill lands in the first post-price compute. Three wastes cut, expected saving ~7–8ms → tick ~6–8ms:
  1. **DefiLlama stablecoins dropped** (`getDefi` fetches chains TVL only): the ~435KB payload cost ~4–5ms of parse per tick for two lightly-weighted regime inputs. `stableSupply`/`stableDelta7dPct` stay null; every consumer null-guards (regime, AI prompt line now omits the segment when null, rich table shows —, grounding corpus filters the 0s).
  2. **Lazy classic fallback**: `sendRich` now takes the fallback as a thunk and builds it only when rich is off or the rich send fails. Building it eagerly cost ~1.4ms on every price tick.
  3. **Watcher reuses the shared macro**: `checkMacroEvents` takes `shared.macro` when the tick passes the shared state instead of re-fetching + re-parsing the FF calendar (~1.5–2ms). Manual `/admin watch` (no shared state) still fetches.
- Also cached: `Intl.NumberFormat` instances behind `fmt.price` (~100 calls/tick) and the Tehran `DateTimeFormat` behind `tehranParts` — identical output, verified by test.
- Tests: 50/50 green (5 new: no stablecoins fetch + regime still computes; prompt has no literal null; lazy fallback built 0x on rich success / 1x on failure; watcher makes no calendar fetch with shared state; fmt.price output identical). One old test updated to the new contract (stable fields null by design).

## [6.1.10] — 2026-11-12

### Added — PV copy for manual sends (owner rule, 2026-11-12)
- **A post sent to the channel manually is now also delivered to the admin PV.** Manual surfaces: panel buttons, `/send*` commands, custom-prompt AI sends, admin resend, and the `/admin` HTTP trigger. The cron path never copies. Mechanism: each `sendChannel*` sender returns the Telegram result (`message_id`); manual call sites pass it to `copyToAdmin` (new helper in `src/telegram.js`), which issues `copyMessage` from the channel to `ADMIN_ID`. Copy failures are logged only and can never fail the send itself. Verified live before shipping: `copyMessage` of the 22:09 manual flagship (msg 11943) to the admin PV returned 200. `sendChannelAll` returns the array of sent results so every post in a bulk send is copied; the sticker is not copied.

## [6.1.9] — 2026-11-12

### Fixed — silent flagship miss, third in a row (21:00, 2026-11-12)
- **The 21:00 flagship missed AGAIN after v6.1.8 — only the price snapshot posted, third consecutive miss (2026-11-11 21:00, 2026-11-12 13:00 + 21:00).** A full-tick replay of the shipped v6.1.8 code (bad CoinGecko night + production AI failure pattern) totals **40 subrequests, under the 50 cap**, posts the snapshot AND sends the admin failure notice — so the cap theory does not explain this miss, and the AI chain is exonerated again (it would have notified). Two silent paths remain, both console-only:
  1. **`scheduledTime` shape:** a seconds-epoch value replays as hm `21:58`, so `cronDispatch` returns `[]` and every product misses while the price snapshot posts. `normalizeTickTs` now accepts ms epoch, seconds epoch, ISO/numeric strings, and falls back to the wall clock on garbage.
  2. **Dispatch catch:** any throw inside a dispatched job died in `console.error` only. The catch now also calls `notifyAdmin`, so a dispatch failure reaches the admin PV with the job name, tick time and error.

## [6.1.8] — 2026-11-12

### Fixed — one Market State build per tick (subrequest cap)
- **Flagship 13:00 (and brief 09:30, macro 08:00) on 2026-11-12 still missed after the v6.1.7 dispatch fix, with a completely empty admin PV.** Root cause, measured with the real code: one `buildMarketState` costs ~23 subrequests (12 data sources, `api()` retries 3× on failure), and the tick rebuilt it per product — price (23) + watcher + flagship rebuild (23) + AI chain (6) = **55 fetches on a healthy tick, 69 with CoinGecko 429s — over the free-plan 50-subrequest cap**. Past the cap every `fetch()` throws, so the flagship's second build died inside the dispatch catch (no post, no notify — the notify fetch itself was over budget too), while the price post, first in the tick, always survived. Live worker verified v6.1.7 via its root endpoint, so this was not a stale deploy.
- The `*/30` tick now builds the Market State **once** in `handleCron` and shares it with the snapshot, the macro watcher and every dispatched product (senders take an optional shared state; panel/manual sends still build their own). Healthy flagship tick: ~32 subrequests, with headroom for retries and fallbacks.

## [6.1.7] — 2026-11-12

### Fixed — dispatch keyed on the cron's scheduled time
- **Flagship 21:00 on 2026-11-11 never dispatched.** `handleCron` ran `sendChannelPrice` + `checkMacroEvents` BEFORE `cronDispatch(tehranParts())`, and `tehranParts()` defaults to `Date.now()` while `cronDispatch` matches `hm === '21:00'` exactly — a tick overrunning the minute boundary silently skipped its product (no log, no notify). The PV had no AI error, proving the chain never ran.
- Dispatch now uses `event.scheduledTime` (Cloudflare's scheduled fire time for the tick) instead of the post-send wall clock, plus a `[CRON] Dispatch tick` log line. Regression test replays the exact 2026-11-11 21:00 tick.

## [6.1.6] — 2026-11-11

### Fixed — AI provider architecture
- **Cross-infrastructure chain.** v6.1.4 put three of five slots on Gemini, so one failure mode (egress geo-block 400 «User location is not supported», capacity 503s, timeouts) sank the whole run — both failure reports on 2026-11-11 show exactly that. The chain is now: Workers AI → Gemini 3.5 Flash-Lite → Groq → OpenRouter Nemotron → Gemini 3.6 → OpenRouter (Gemma 4 31B → free router). Gemini 3.8 removed (documented capacity collapse, never succeeded in production).
- **Workers AI provider** (`@cf/qwen/qwen3-30b-a3b-fp8`, catalog-verified): runs on the same platform as the Worker, so it cannot be geo-blocked. Activates automatically when the `AI` binding is added in the dashboard; skipped silently until then.
- **Groq provider** (`llama-3.3-70b-versatile`, catalog-verified): activates automatically when the `GROQ_API_KEY` secret is set; skipped silently until then.
- **Geo-block memo:** one Gemini «User location is not supported» 400 marks Gemini blocked for 30 minutes; later Gemini steps skip instantly instead of burning the deadline.
- **OpenRouter empties fixed:** response extraction now handles string content, array-of-parts content and errors embedded in 200 bodies (shared with Groq); Nemotron's reasoning is tamed (`effort: low, exclude: true`) — at the old 1500-token cap its chain-of-thought consumed the whole budget and the answer came back empty.
- **Token budgets:** 1500 → 4096 output tokens on Gemini, OpenRouter and the new providers (the bilingual analysis plus Gemini 3.x thinking no longer truncates mid-format; MAX_TOKENS/length finishes are now named in the failure diagnostics).
- **Validator judges content, not dialect:** drafts are normalized (markdown `**bold**`, `##` headings and bare heading lines become canonical sections) before the section/conclusion checks — a Gemini 3.6 draft was rejected with «only 1 section» purely for answering in markdown.

## [6.1.5] — 2026-11-03

### Added
- **Rich Mode toggle in the admin panel** (System section): one tap switches every rich-capable post between the rich format and the classic format (config key `rich_mode`, honored centrally by `sendRich`; the panel header shows the current state).
- **Rich variant of the legacy AI analysis post**: panel `/sendai`, custom-prompt sends and the Send All bundle previously delivered this post in the classic format only — it now renders rich (section headings, native key-metrics table, Persian summary in an expandable quote) with the classic text kept as fallback.

## [6.1.4] — 2026-11-03

### Changed
- **AI fallback chain rebuilt** (deep-research-backed, report 2026-11-03): the primary is now **Gemini 3.5 Flash-Lite** (fastest, ~500 free req/day) instead of Gemini 3.8 Flash, whose documented Oct–Nov 2026 capacity collapse (late 503s, requests hanging to client timeouts, ~25s TTFT even when healthy) was the root cause of the «AI analysis failed» admin alerts. New order under one ~75s global deadline: 3.5 Flash-Lite (15s) → 3.6 Flash (12s, thinking low) → OpenRouter Nemotron (18s) → 3.8 Flash (remaining budget, thinking low) → openrouter/free. The AI Status panel test now exercises the Lite primary.

### Removed
- **Gemini 2.5 Flash** (deprecated 2026-11-02; 404 for new projects, auto-routes to Flash-Lite from Dec 1) and the dead OpenRouter free models **gemma-4-31b-it:free** (upstream 429, 0/7 days in live probing) and **inkling:free** (403 for plain API calls, retiring Nov 4).

## [6.1.3] — 2026-11-03

### Changed
- **AI failure notifications now say why**: when the legacy AI post or the Flagship fails and the channel stays silent, the admin notification lists one short reason per provider/stage — e.g. `gemini-3.8-flash: HTTP 429 …`, `gemini-3.6-flash: circuit open`, `gemini-2.5-flash: invalid response (only 1 section)`, `openrouter …: HTTP 500 …` — instead of a generic "failed" line. The Flagship notification appends its validation errors (or "AI returned no result" plus the provider reasons). Reason lines are HTML-escaped and capped at 8. No sending behavior changes — only the notification content.

### Fixed
- **Flagship and Event Flash never published end-to-end**: the AI result object (`{text, source}`) was passed to the validators and post builders instead of its text, and the legacy chain's format gate (≥3 `<b>` sections + Persian + conclusion) rejected the v6 `===SECTION===` draft format inside the provider chain — so every Flagship silently failed validation and every Event Flash fell back to the programmatic text. Both products (and the PV flagship preview) now call the chain in a new raw mode — no legacy format gate, no legacy cache — and are judged by their own validators as designed.

## [6.1.2] — 2026-11-02

### Changed
- **Persian posts are rich again**: the v6.1.1 classic-for-FA routing is reverted by owner decision — rich design for both languages, accepting minor bidi quirks in Persian. FA headings (snapshot verdict, flagship masthead) now lead with the Persian text so they can right-align.

## [6.1.1] — 2026-11-02

### Fixed
- **Persian rendering**: rich-message blocks keep LTR grids/alignment, which jumbled Persian text and never right-aligned lines starting with Latin tokens. In FA mode all posts now deliver as classic messages, whose paragraphs auto-detect RTL. The FA Morning Brief classic was rebuilt with the full content (majors, overnight movers, breadth, key levels, market totals, headline), Persian lines carry an RLM mark, and the FA flagship prompt now requires every line to begin with a Persian word.

## [6.1.0] — 2026-11-02

### Added
- **Channel language switch (English / فارسی)**: a language section at the top of the bot's admin panel (config key `lang`) switches EVERY channel post between English and full Persian — snapshot, brief, flagship (the AI writes the entire analysis natively in Persian), movers, macro calendar, event flash + polls, weekly, F&G, futures, alerts and the legacy AI post. Dates and the PV keyboards follow the selected language. Chart images keep English labels (QuickChart's font cannot shape Persian script).

### Changed
- **Admin panel rebuilt**: status header (version, channel language, auto-posts), the language switch, send-now buttons for every product (Price, Brief, Flagship, Macro Calendar, Movers, Weekly, Volume, Trending, F&G, Futures, legacy AI, All), plus the existing AI configuration and system sections. New admin commands: `/sendbrief`, `/sendflagship`, `/sendmacro`, `/sendweekly`. The main-menu "🧠 AI Analysis" button now returns a real flagship analysis in PV (it was dead).

### Fixed
- Alert toggle buttons in PV crashed on a missing import (`getAlertState`/`setAlertState` now exported from senders and imported by the bot).

## [6.0.0] — 2026-11-02

The market-desk release: the bot now builds one unified picture of the market and reasons over it.

### Added
- **Market State layer** (`src/state.js`): every cycle assembles prices, global metrics, Fear & Greed (today + yesterday), Binance funding, Deribit open interest + DVOL, mempool.space fees/hashrate, DefiLlama TVL + stablecoin supply/flows, the ForexFactory calendar (Tehran-day bucketing, next high-impact, week ahead) and keyword-filtered RSS headlines into one structured object, persisted to KV (`state:latest` + hourly history). Every source is fail-soft; prices remain the only hard requirement.
- **Regime Engine v2**: a purely computational regime (RISK_ON / RISK_OFF / RANGE / SQUEEZE_RISK / CAPITULATION / EUPHORIA) with a 0–100 score and its top numeric drivers — printed on posts and fed to the AI so tone follows the data.
- **Rich delivery**: channel posts are sent rich-first (`sendRichMessage`, Bot API 10.1+) with automatic fallback to the classic HTML format. The price snapshot uses the approved design: a content-rich BTC chart (labeled axes + average line), verdict heading, native tier tables (Tier 1 open, long tiers in labeled collapsibles), and the classic quote footer.
- **Flagship Analysis** (13:00 + 21:00 Tehran, replaces the 8-hourly AI bundle) — the channel's only analysis post: verdict, overview, three ranked drivers, a market-in-numbers table rendered from the state, three data-triggered scenarios (Base/Bull/Bear), a mandatory invalidation line, and the Persian summary folded into an expandable quote. Charts belong to the price post only; every other post is informational. A **numeric grounding validator** rejects any draft containing a figure that does not exist in the Market State — a rejected draft is rewritten once, then the channel stays silent.
- **Morning Brief** (09:30 Tehran): overnight moves, regime, and real BTC key levels from the 7-day series.
- **Macro Calendar** (08:00 Tehran): a dedicated daily ForexFactory post — today's releases at Tehran times with forecast/previous (actuals when printed), high-impact marked, low-impact folded.
- **Macro Watch + Event Flash**: ~75 minutes before a high-impact print the channel gets a watch post and an event poll; minutes after the release, an Event Flash with actual vs forecast vs previous closes the loop. A once-a-day spike poll fires on ±5% BTC days.
- **Weekly Deep Dive** (Friday 20:00 Tehran): a 7d top-movers chart, week performance for all 32 coins, the regime path, next week's calendar — and a **scenario scorecard** grading the week's own flagship calls (triggers fired + 24h follow-through) from the recorded scenario ledger.
- **Top Movers** posts are rich now, with a market-wide 24h bar chart (top gainers/losers) above the tables.
- **Scheduling**: the cron pattern count is unchanged from production (3). The v6 products ride the existing 30-minute pattern, dispatched by Tehran clock (calendar 08:00, brief 09:30, flagship 13:00/21:00, weekly Fri 20:00, macro watcher every tick).

### Changed
- The 8-hourly bundle keeps its sticker + F&G + futures posts; the AI analysis moves to the flagship slots.
- Version unified at 6.0.0.

## [5.1.0] — 2026-11-02

Final release of the 5.x line — ships the full overhaul described under 5.0.0 below (developed as 5.0.0, released as 5.1.0).

The channel-strategy expansion — Macro Watch (ForexFactory calendar), market-moving RSS news, event-anchored polls, chart images, on-chain context, and a redesigned AI analysis system that reasons over a unified market-state — is planned as **v6.0.0** (see the v6 plan).

## [5.0.0] — 2026-11-02

Full overhaul (repo, code, and posts).

### Added
- Test suite (`node:test`, 14 tests) and a GitHub Actions CI workflow.
- `AGENTS.md` with the project's product contracts.
- Snapshot context line (BTC dominance + Fear & Greed), best/weakest line, 7d change for Tier 2/3, Tehran-time headers on channel posts.
- Trending posts now show live prices; Fear & Greed shows yesterday's value and delta.
- Futures post covers 6 symbols and shows open-interest change vs the last snapshot.
- Optional `TELEGRAM_WEBHOOK_SECRET` verification for the webhook.

### Changed
- Split the 2,472-line `src/index.js` monolith into focused modules (`config`, `utils`, `data`, `ai`, `store`, `telegram`, `posts`, `senders`, `bot`, `index`).
- AI chain refreshed after a catalog audit: Gemini 3.8 Flash → 3.6 Flash → 2.5 Flash → live-verified free OpenRouter models (the previous OpenRouter free list was 6/7 retired). Fresh, shorter analysis prompt with five hard rules and a worked example.
- Top Movers now scans the whole Binance USDT market (volume-filtered, stable/leveraged pairs excluded) instead of only the 32 tracked coins; tracked coins are ⭐-marked.
- Price alerts became percentage-move alerts (±5% BTC/ETH, ±7% SOL on 24h change) — absolute thresholds silently went stale.
- AI failure no longer posts a fallback report to the channel: the bot stays silent and notifies the admin in private chat.
- `wrangler.toml` worker name corrected to `tradeagentiv` (matches the deployed Worker); version unified across repo (was 2.5.0 in package.json vs 4.3.2 in code).

### Fixed
- Three tracked coins silently vanished from every post because their CoinGecko IDs were renamed: POL (`polygon` → `polygon-ecosystem-token`), INJ (`injective` → `injective-protocol`), WIF (`dogwifhat` → `dogwifcoin`). A missing-coin guard now logs any future rename loudly. Verified live: 32/32 coins return.
- Movers/Trending/Futures senders posted placeholder "data unavailable" messages to the channel when their source failed; they now stay silent.
- AI post printed BTC dominance as a raw float (`59.96618263803912%`) and an empty "Futures Pulse" heading when futures data was null.
- AI post sections and Persian bullets arrived glued together; the builder now separates them, and the Persian separator off-by-one is fixed.
- `buildAlert` had a `<<blockquote>` typo that broke alert HTML.
- "Yesterday" snapshots were overwritten by every AI run (every 8h); snapshots are now stored under dated keys.
- `fetchWithTimeout` never aborted the underlying fetch; it now uses `AbortController`.
- Send-all reported ✅ for sends that were actually dedup-skipped; it now reports skips honestly.
- Alert toggle buttons in private chat had no admin check and controlled channel-wide alerts; they are admin-only now.
- Plain chat text in private chat no longer gets an "Unknown command" reply; unknown *commands* still do.
- `/debug` no longer exposes the token preview, channel ID or admin ID; the 500 handler no longer returns stack traces; the Gemini API key is sent via header instead of the URL.
- Stale AI model names in logs/status (models were called "2.0 Flash" / "1.5 Flash-8b" while actually being 3.5 / 2.5) — names now match the models called.

## [4.3.2] — 2026-06-07

Last release of the single-file era (v4.3.2-FINAL): Gemini migration, 3-tier coins, Emotion Engine, dedup v3, sticker bundle.
