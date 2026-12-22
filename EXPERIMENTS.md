# Experiments log (hill climbing)

lemma-is is tuned for **search recall and indexing**, and that is a balancing act: over-indexing compound parts and
alternative readings sometimes helps recall, sometimes floods results with noise. We improve by small, recorded steps.
Every change that alters what gets indexed gets an entry here **before** it ships — hypothesis, change, measurement,
verdict, decision — plus the directions we tried and rejected, so we never swing back into them.

## Rules of the climb

1. **Small steps.** One hypothesis per experiment; a batch may hold several, each listed separately with its own verdict.
2. **Rules where reliable, curated lists for the long tail.** A general rule must hold across the corpus; a short curated
   list beats widening a rule for a handful of words; a pile of one-offs where a principled rule exists is a smell.
3. **Measure the balance, not just the fix.** Report net index-term change on a real corpus sample (terms added / removed,
   with samples of each) and a blind relevance judgment on a downstream search (althingi-search A/B, see below).
4. **Prefer fixing on the consumer side** (query weighting, part weight, phrase handling) when the problem lives there.
5. **Default changes need evidence; arguable changes go behind an option.**
6. **Record the dead ends** in "Directions not to repeat".

## How to measure (current harness)

- Unit/regression: `pnpm test` (tests/compound-recursion.test.ts holds the parliamentary compound table).
- Index-term diff on 2,458 docs (IGC samples + althingi fixture paragraphs): `corpus-diff.ts` (kept in the althingi
  session scratchpad; move into `scripts/` when it stabilises).
- Downstream blind A/B: althingi-search full session-157 corpus (11,974 speeches) restored twice locally, one reindexed
  with the candidate; `scripts/ab-search.ts` in ~/Code/althingi prints top-N per query; a blind judge (model `fable`)
  scores P@5 with the strict rubric in ~/Code/althingi/docs/EVAL-phase0.md, unaware which side is the baseline.
- Objective downstream signal: althingi `scripts/eval.ts` auto MRR (100 random matter titles → speeches on that matter).

- Retrieval on gold corpora: `pnpm benchmark:retrieval --candidate <bin> [--split dev|test]`. A sentence is a document,
  every gold lemma of a content word is a query. macroR/macroP are per-query means; junk/word counts whole-word terms
  that are no gold lemma of the sentence. Dev: UD_Icelandic-GC train and even-numbered IFD documents. Test: GC dev+test,
  PUD, Modern, odd IFD documents. **Tune on dev; run test once, to confirm.**
  GC, PUD and Modern go in `data/ud/{GC,PUD,Modern}`, IFD in `data/ifd/ifd.jsonl` (all gitignored). GC lemmas are gold; Modern is
  only partly corrected by hand; IFD is 1980s text and its licence is unclear, so nothing is derived from it.

## Log

### E0 — althingi-side indexing rounds v1–v5 (2026-11-10, lemma-is 0.12.0, no lemma-is change)

Recorded in ~/Code/althingi/docs/EVAL-phase0.md. Relevant to lemma-is:
- Compound parts indexed at full weight polluted results → parts moved to a separate low-weight field (consumer side). **Kept.**
- Query side expanding *known* dictionary compounds into their parts (verðbólga ↔ verð; lögregla ↔ lög & regla)
  hurt precision → known words are searched whole; only unknown compounds get per-part groups. **Kept.**
- `ts_rank_cd` length normalisation flag 0 → net regression. **Rejected.**
- Set → multiset (term frequency) → slight quality gain, new risk that repetitive off-topic paragraphs reach rank 1. **Kept**, cap TF considered.
- Open finding that motivated E1: splitter stops at the first binary split (lögreglustjóraembættin, ríkislögreglustjóri never yield `lögregla`).

### E1 — batch/althingi-fixes: recursive splitting + reading selection + junk-part cleanup (2026-11-11)

Branch `batch/althingi-fixes` (68b5b34, 1fba35a, 16e61f3) on 0.12.0.

| # | change | kind | why |
|---|---|---|---|
| 1 | Pipeline indexes compound parts as-is, no re-lemmatising of headwords | rule | re-lemmatising expanded parts into homographs (stjóri→stjóra/stjór, heilbrigði→heilbrigður) |
| 2 | Known words decompose via their **primary** headword | rule | consistent across inflections; unioning all readings split `flóknum` via rare `flóki` |
| 3 | Constituent reading selection: tail shares word class with whole; noun tail → that lemma; genitive left reading; noun over verb/adj; drop readings ≥10× rarer | rule | kills verb/adj homographs as parts |
| 4 | Recursion into constituents ≥10 letters or with productive prefix; bounded, cached; intermediates kept | rule | `lögreglustjóraembætti` → … + `lögregla`; 10-letter floor stops `lögregla` → lög+regla |
| 5 | 5 % frequency factor in split scoring | rule | near-tie breaking (höfuðborg+svæði over höfuð+borgarsvæði) |
| 6 | `X- og/eða/né Y` coordination reconstruction | rule | `umhverfis- og samgöngunefnd` produced lemma " og samgöngunefnd" (committee search matched 1,089 speeches) |
| 7 | No suffix-stripped guess for decomposed unknown words | rule | `vindorkuverkefna` → truncated `vindorkuverkefn` |
| 8 | `PRODUCTIVE_PREFIXES` (6), `NEVER_PART_LEMMAS` (6), +3 `ALWAYS_SPLIT_OVERRIDES`, +16 `PROTECTED_LEMMAS`, +3 derivational tails | curated | long tail where rules misfire |

Measured (index-term diff, 2,458 docs, balanced): unique doc-level index terms 172,644 → 147,468 (**−14.6 %**);
removed 3,670 distinct (top: staði, viða, inni, sjár, lögur, ingi, stjóra, stjór, máli, lagi — homographs/truncations);
added 865 distinct (top: völlur, lýsing, þjóð, þing, ríki, lögregla, búnaður). Arguable losses: `dagur` (gjalddaga),
`smíði` (tónsmíðum), `löggjafi` → löggjöf, `veiðar` → veiði (selveiðar). Perf: comparable (splits slightly slower,
paragraphs faster via headword cache).

Downstream (althingi full 157 corpus): auto MRR 0.809 → **0.842**. DB p95 33.8 → 27.9 ms.
Blind judge (fable, 49 queries: 19 golden, 20 compound-stress, 10 own probes; X = branch, Y = 0.12.0, unblinded after):
mean P@5 branch 0.776 vs 0.12.0 0.788 — **parity as a package** (2 wins, 2 losses, 45 ties; golden set saturated, 18/19 tie).
Signal is per behaviour:
- **Coordination (branch worse):** `umhverfis- og samgöngunefnd` → query OR-group included the bare shared head `nefnd`
  (`mennta- og barnamálaráðherra` → bare `ráðherra`), flooding results with generic committee/minister speeches
  (P@5 0.4 / 0.2 vs 0.8 / 1.0 on 0.12.0).
- **Part-only matches (0.12.0 over-ranked them, branch better):** with 0.12.0, documents containing only
  `heilbrigðis-`/`framhalds-`/`umhverfis-` compounds outranked exact-lemma documents (`framhald` 1.0 vs 0.6).
- **Deep heads (branch only):** `framhaldsskólakennari` → `kennari` (kennarar kjarasamningar 3 hits vs 2).
- Equal in both, not differentiators: head-part indexing (stjóri, gjald, skóli, orka), homograph noise (heilbrigður,
  hæla, vinda), idioms (gera ráð fyrir), proper-name collisions (Jens Garðar → garður), OOV compounds with zero hits.

Verdict: keep the batch, fix coordination. Decision: → E2.

### E2 — coordination never emits the shared tail as a part (2026-11-11)

Hypothesis: in `X- og Y` the shared tail (nefnd, ráðherra, miðlun) is the generic head of both words; as a part it is
pure noise at query time. Change (rule): `coordinationWords` returns the reconstructed tail; its lemmas are filtered out
of the coordination token's compound parts. Full words and modifiers kept (`umhverfisnefnd, samgöngunefnd, umhverfi`).
Tests: compound-recursion asserts no bare `nefnd` / `ráðherra` / `miðlun`. Suite 411 passed.
Blind re-judge (round 2, same judge, Y control returned identical lists): `mennta- og barnamálaráðherra` 0.2 → **1.0**
(= 0.12.0), `umhverfis- og samgöngunefnd` 0.4 → **0.6** (0.12.0 0.8 via its heavier modifier-part weighting), `allsherjar- og
menntamálanefnd` 1.0 = 1.0; 15 tied queries byte-identical (leikskólar ranks 8↔9 swap). Projected mean P@5 ≈ **0.797 vs 0.788**.
Verdict: ready to ship. Decision: **released as 0.13.0** (E1 + E2).

Next smallest step (later batch, E3 candidate): the bare *modifier* in a hyphen expansion (`mynd` / `hljóð` in `hljóð- og
myndmiðlun`) floods the same way the bare head did; rank whole-conjunct matches above modifier-only matches, or drop the
modifier when it is a frequent simplex. Verify: `hljóð- og myndmiðlun` brings the myndmiðlun speech to #1 and
`umhverfis- og samgöngunefnd` stays ≥ 0.6.

### E3–E7 — recall and junk, measured on gold corpora (2026-12-22)

Why a new harness: the judged althingi queries are saturated (E1), and lemma accuracy punishes harmless annotation
differences. Junk is a goal of its own here: it costs index size and precision even where P@5 does not move.

**E3 — unlisted compounds.** Hypothesis: most misses are compounds BÍN lacks. Change (rule): lemma = head as written +
lemma of the longest known tail; nominal tails only when there are any; a linking -s- belongs to the head; inflectional
endings are no tails. Also: acronyms were dropped by token kind, `nr.` kept its period. Verdict: keep.

**E4 — which forms core holds.** 114,001 of 350,000 forms had zero corpus frequency, 113,979 of them starting with "a": sort order
filled the quota. 58 % of the rest are derivable at runtime. Change: frequent forms, then the unseen inflections of
common lemmas; skip what the runtime resolves, verified with the real runtime. First version also skipped `flokkur` and
`verkefni`, which broke them as compound parts. Common headwords and words under 8 letters are now always listed.

**E5 — readings nobody uses.** The 200 most common wrong (form, lemma) pairs make up 56 % of all junk (á→ær, hún→húnn, frá→frár).
Trained on GC, tested on IFD dev: BÍN's register labels alone cut junk 6 %; dropping readings unseen in ≥ N attestations:

| N | junk/word | gold readings lost of 254,346 |
|---|---|---|
| labels only | 0.544 (from 0.577) | 17 |
| **20** | **0.420** | **84** |
| 10 | 0.401 | 204 |
| 5 | 0.376 | 345 |

Change (data): flag, do not delete; only indexing skips them. N = 20. The evidence is one news/government corpus; a second one
should confirm the list. Same rebuild: Kristín format, spelling variants merged, names flagged.

**E6 — junk parts.** Audit of the 230 most common splits in GC. Rules in the changelog. This reverses one E1 expectation:
`meðalhóf` no longer yields `hóf`. There is no gold for parts, so this rests on reading the lists; parts/word 0.29 → 0.19.

**E7 — stopword homographs.** `sumarið` has the lemma `sumar`, which is also a pronoun on the stopword list, so the noun
vanished in every form. Around 45 lemmas had this. Change (rule): keep a noun or verb reading of a form that is no stopword itself.
Still open: the bare query `sumar` or `vor` is a stopword and matches nothing.

Test splits, confirmation run:

| macroR / macroP / junk per word | GC | PUD | Modern | IFD |
|---|---|---|---|---|
| core 0.13.0 (10.0 MB) | 93.2 / 79.5 / 0.54 | 88.9 / 78.0 / 0.56 | 95.0 / 85.7 / 0.54 | 85.1 / 75.2 / 0.55 |
| 200k forms (5.3 MB) | 98.6 / 84.8 / 0.41 | 95.4 / 84.9 / 0.41 | 98.6 / 89.1 / 0.39 | 96.2 / 86.1 / 0.39 |
| **core, 350k (9.1 MB)** | 98.9 / 85.2 / 0.41 | 96.0 / 85.4 / 0.41 | 98.8 / 89.3 / 0.39 | 97.8 / 87.4 / 0.39 |
| all forms (33 MB) | 99.1 / 85.3 / 0.41 | 96.2 / 85.6 / 0.40 | 98.9 / 89.5 / 0.39 | 99.4 / 89.0 / 0.38 |
| full 0.13.0 (115 MB) | 97.8 / 84.0 / 0.54 | 93.5 / 82.6 / 0.55 | 97.9 / 88.5 / 0.54 | 98.6 / 88.1 / 0.52 |
| **full (115 MB)** | 99.1 / 85.5 / 0.41 | 96.2 / 85.8 / 0.40 | 98.9 / 89.6 / 0.39 | 99.4 / 89.0 / 0.38 |

Terms per word 1.75–1.87 → 1.54–1.62. The test splits were run twice: once to confirm, and again after the space-in-lemma fix
below, which moved no number by more than 0.02 points.

Best guess (gold lemmas found on every 8th IFD sentence): full 84.1 → 86.7 %, core 78.7 → 85.6 %.
Speed, news text, same machine, warm: core 281k → 535k words/s without splitter, 110k → 182k with; full 220k → 457k and 96k → 173k.
Verdict: keep.

Downstream (althingi, 11,974 speeches, 0.13.0 vs 0.14.0, each side with its own index): whole-word terms 3.44M → 3.13M, part terms 793k → 609k.
MRR over 129 matter titles 0.790 → 0.808 as typed, 0.816 → 0.821 with the three rarest lemmas; `eval.ts` on 100 titles 0.837 → 0.829.
Blind judge (fable): 50 queries, 11 with a changed top 5. Mean P@5 on those 0.736 → 0.773; 2 wins, 3 losses, 6 ties. The losses are
single-position swaps of the same hits. The wins are the two season queries (`kosningar vorið` 0.2 → 0.6, `strandveiðar sumarið` 1.0 on
3 hits instead of 5), which need the consumer to use `isContentHomograph` if it filters stopwords itself; althingi did, and hid E7.
Decision: **released as 0.14.0**.

A bug worth remembering: merging variants gave 1,302 single words a lemma with a space (`einskonar` → `eins konar`), which breaks
`to_tsquery`. No metric showed it. There is a test now.

## Directions not to repeat

- Splitting **known** dictionary compounds on the query side (E0): precision loss outweighs recall gain.
- `ts_rank_cd` normalisation flag 0 (E0).
- Unioning all lemma readings of a known word before decomposing (E1 #2): splits via rare homographs.
- Lowering the recursion floor so 8-letter constituents split (E1 #4): `lögregla` → lög+regla reintroduces `-lög` noise.
- Emitting the bare shared head of a hyphen coordination in any form (E1 → E2).
- Dropping modifier- or head-part indexing altogether (E1 judge): parts carry real recall (loftslag, hæli, strönd, kennari).
- Pruning alternative readings to raise P@5 (E1 judge): equal in both variants, not where quality is lost. E5 prunes for index size
  and precision, and only readings with evidence against them.
- Fixing idiom / proper-name noise through decomposition (E1 judge): wrong layer.
- More golden-topic queries to decide lemma changes (E1 judge): saturated; use simplex-vs-compound and coordination probes.
- Filling core by sort order or listing every frequent form (E4): wasted a third of it.
- Keeping short names whole by length (E6): blocks Sniðfoss and Myndmiðlun. Match given-name endings instead.
