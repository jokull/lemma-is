# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [0.14.0] - 2026-12-22

Better recall with less junk, measured by search instead of lemma accuracy on four gold corpora (`EXPERIMENTS.md` E3–E7). On held-out news text, one-word queries find 98.9% of the relevant sentences with the core model (was 93.2%) and 99.1% with the full one (was 97.8%), with about a quarter fewer wrong terms. **Index-affecting: consumers should reindex. The new binaries need the new runtime; older runtimes refuse them.**

### Added

- **Unlisted compounds are lemmatized through their last part**: `vindorkuverkefna` → `vindorkuverkefni`, `froskmennirnir` → `froskmaður`, `Suður-Afríkumenn` → `suður-afríkumaður`. Also in `lemmatizeWithPOS`/`lemmatizeWithMorph`, which returned nothing for these. New: `isCompound(word)`, `resolveCompound(word)`, `wordForms()`.
- **Rare readings** (`isRare`): readings BÍN marks as obsolete, poetic, dialectal or wrong, and readings that never occur in 20 or more gold-tagged occurrences of a form (`á` → `ær`, `hún` → `húnn`). `lemmatize()` still returns them, `processText` and everything built on it leave them out. `rareReadings: true` brings them back.
- **Name readings** (`isName`): `Einar` the name is kept next to `einar` the pronoun. Documents index names from capitalized words only, queries match them in any case. Option `names`.
- `scripts/benchmark/retrieval-eval.ts` (`pnpm benchmark:retrieval`) and `scripts/build-core.mts`.

### Changed

- **Data source is BÍN's Kristín format** (KRISTINsnid.csv, 2026-12-14), which carries the grades, registers and cross-references used above. Spelling variants share one lemma (`skrítinn` → `skrýtinn`).
- **Core binary**: 9.1 MB, was 10.0. 114,000 of its 350,000 forms never occurred in the corpus and were there because they start with "a"; it now completes the paradigms of common words and leaves out compounds the runtime resolves.
- **`loadFromBuffer` accepts a `Buffer`/`Uint8Array` and reads it in place.** The README told you to pass `buffer.buffer.slice(...)`, which copies: 220 MB instead of 110 for the full model until the first copy is collected.
- **Lookups compare bytes** instead of decoding strings. `processText` is about 1.7–2x faster.
- **Compound parts**: a particle or preposition plus a simple word is not split (`viðtal`, `fyrirtæki`, `meðalhóf`), nor are given names and patronymics. The tail of a headword must be in headword form or be a common word, frequency weighs more in choosing the seam, and frequent lexicalized words (`rannsókn`, `ástæða`, weekdays, …) are protected. Parts per word drop by about a third.
- **Best guess** (`disambiguated`): ignores rare readings, reads a capital inside a sentence as a name.

### Fixed

- With `removeStopwords`, nouns and verbs spelled like a stopword were dropped in every form: `sumarið`, `vorið`, `mótið`, `bakið`, `minntist`, `nam`.
- Acronyms (`BBC`, `FH`) were not indexed at all.
- `isContentHomograph(lemma, surface, lemmatizer)` is exported, for code that filters `processText` tokens itself.
- `nr.` indexes `nr`, so a query without the period matches.
- Core dropped the right lemma of some known words when it equalled a suffix-stripped guess.

## [0.13.0] - 2026-11-11

Tuned by blind A/B on the althingi-search corpus (11,974 parliamentary speeches); experiments, verdicts and rejected directions are recorded in `EXPERIMENTS.md` (E1, E2). Net: P@5 parity-to-better (≈0.797 vs 0.788 on 49 judged queries), matter-title MRR 0.809 → 0.842, no regressions on 15 tied queries. **Index-affecting: consumers should reindex.**

### Added

- **Recursive compound decomposition** (`CompoundSplitter`): a constituent that is itself a dictionary compound is decomposed further (depth ≤ 3; only constituents of 10+ letters or carrying a productive prefix), keeping the intermediate lemma — `lögreglustjóraembættin` → `lögreglustjóri` + `embætti` + `lögregla` + `stjóri`, `ríkislögreglustjóri` → `ríkislögregla` + `stjóri` + `ríki` + `lögregla`, `húsnæðislánasjóður` → `húsnæðislán` + `sjóður` + `húsnæði` + `lán`.
- **`PRODUCTIVE_PREFIXES`** (exported, curated): `ríkis-` → `ríki`, `höfuð-` → `höfuð`, `aðal-`/`endur-`/`utanríkis-`/`innanríkis-` → nothing. `aðalmeðferð` indexes `meðferð` (not `aðal` + `aðall`), `utanríkisráðherra` indexes `ráðherra` (not `utan` + `ríkisráðherra`), `endurskoða` → `skoða` (not `önd`).
- **`NEVER_PART_LEMMAS`** (exported, curated): rare noun homographs of frequent inflected forms that frequency cannot separate (`lagi`, `máli`, `ríkir`, `verki`, `landi`, `vaxta`) are never indexed as constituents.
- `LemmaWithPOS.rank` — corpus-frequency rank of the lemma (`BinaryLemmatizer` fills it in `lemmatizeWithPOS`/`lemmatizeWithMorph`); `LemmatizerLike.lemmatizeWithMorph?`.

### Changed

- **Compound parts are headwords only, and constituent readings are selected rather than accumulated.** Known words decompose via their primary headword (so every inflection of `lögreglustjóri` yields `lögregla` + `stjóri`; `loftslagsmálum` → `loftslag` + `mál`, not `máli`/`mála`; `kjarasamningar` → `samningur`, not `samning`). Per constituent: the tail shares a word class with the whole word (Icelandic compounds are right-headed — a noun never ends in the verb `stjóra` or the adjective `illur`), a tail that is itself a noun headword is that lemma only, a genitive first part resolves to its noun (`vaxta-` → `vöxtur`, `skóla-` → `skóli`), noun readings beat verb/adjective readings, and noun homographs 10× rarer than the best reading are dropped (`stjór`, `herri`, `sjár`, `alþing`). Verb homographs (`borga`, `embætta`, `mála`, `framkvæma`) and function-word readings (`þegar`) no longer appear in `parts`.
- **`processText`/`extractIndexableLemmas` index compound parts as-is** instead of re-lemmatizing them; re-lemmatizing a headword expanded it into every homograph of its own surface form (`stjóri` → `stjóra`/`stjór`, `heilbrigði` → `heilbrigður`, `kerfi` → `kerfa`).
- Constituent frequency is a small scoring factor (5%), breaking near-ties toward frequent constituents (`höfuðborg` + `svæði` over `höfuð` + `borgarsvæði`).
- `ALWAYS_SPLIT_OVERRIDES` results no longer list the word itself in `parts` (it stays in `indexTerms`). New overrides: `samgönguráðherra`/`samgönguráðuneyti` (algorithmic split was `samgönguráð` + `herra`), `landbúnaður` (was `landbú` + `naður`).
- `PROTECTED_LEMMAS` additions: lexicalized `lögregla`, `heilbrigði`, `kynslóð`; frequent short simplex words whose headword happens to split into two dictionary forms (`lítill` → `lít` + `illur`, `heimill`, `flókinn`, `þekking`, `forsenda`, `kostnaður`, `tilfelli`, `enginn`, `sérstakur`, `höfundur`, `pólitískur`, `tiltekinn`). `DERIVATIONAL_SUFFIX_LEMMAS` also matches the surface tail: `-leysi`, `-semi`, `-skapur`.
- **Hyphenated coordination resolves to full words** (`processText`/`extractIndexableLemmas`/`buildSearchQuery`): `umhverfis- og samgöngunefnd` (one tokenize-is word token) indexed the raw string, `umhverfi` and the lemma `" og samgöngunefnd"`. It now indexes `umhverfisnefnd` (head + the shortest tail of the full word that is a dictionary word), `samgöngunefnd` and the modifier part `umhverfi`; never a multi-word or whitespace lemma, and never the bare shared tail (`nefnd`, `ráðherra`), which flooded committee/minister searches. Compound splitting runs on the resolved words, not the raw token.
- **An unknown word that decomposes as a compound keeps no suffix-stripped guess**: `vindorkuverkefna` indexed the truncation `vindorkuverkefn` (the foreign-name fallback); it now indexes `vindorkuverkefna` + `vindorka` + `verkefni`. Foreign names (`Obamas` → `obama`) are unchanged.
- Measured on 2,458 documents (IGC samples + althingi speech fixtures, balanced mode): −14.6% document-level index terms; 27.4k part occurrences removed (top: `staði`, `viða`, `inni`, `sjár`, `lögur`, `ingi`, `réttir`, `ráði`, `verkur`, `för` — all homographs or truncations), 2.2k added (top: `völlur`, `lýsing`, `þjóð`, `stæði`, `þing`, `festing`, `heimur`, `minjar`, `ríki`, `lögregla`). Benchmark snapshots: `uniqueLemmas` down (NEWS 55 → 49: −`menna`, `húsnæðislánaregl`, `borga`, `stjóra`, `stjór`, `bæra`, `samfélagsfund`, `funda`, +`land`, `búnaður`; LEGAL 54 → 46: −`taka`, `tak`, `tækur`, `vina`, `sveita`, `sjá`, `sjár`, `særa`; TECHNICAL 44 → 35: −`taugasamskipt`, `tauga`, `efnaveg`, `efna`, `efinn`, `efi`, `vega`, `för`, `far`; LITERARY 35 → 28: −`gluggur`, `vinna`, `unnur`, `unninn`, `unna`, `menna`, `ana`; CONVERSATIONAL −`gin`), LITERARY `compoundsFound` 3 → 1 (`gluggann` → `gluggur` + `unna` and `fuglana` → `fugl` + `ana` no longer split).

## [0.12.0] - 2026-08-10

### Added

- **Unknown-form inflectional fallback in `lemmatize()`**: missing word forms now strip common Icelandic endings and re-look-up the stem, returning only real dictionary lemmas — `skógs` → `skógur`, `kýrnanna` → `kýr`, `vinsins` → `vinur`, `óxum`/`óxu` → `vaxa`, and core-model gaps like `brandinn` → `brandur`. Closes #6 and the core gaps in #10.
- **Full model ships in the npm package** (`data-dist/lemma-is.bin` plus the `lookup.tsv.gz`/`lemmas.txt.gz` sidecar). The full binary resolves every form the core leaves unchanged. Closes #10.
- **`isKnown` on `LemmatizerLike`**; `CompoundSplitter` now requires compound parts to be raw dictionary word forms, so suffix-stripped pseudo-words (e.g. `slán` in `húsnæðislán`) can't hijack a split.
- **Known compound headwords decompose** (`CompoundSplitter`): inflected forms of compounds the model knows as headwords now split via the headword's own decomposition (cached per headword), so the full model indexes `húsnæðisláninu` → `húsnæði` + `lán`, `kreditkortsins` → `kredit` + `kort`, `skólamatnum` → `skóla` + `matur` — previously `isCompound: false` for every headword the full model knew. Ordinary known words (hestinum, stráknum) stay protected. Closes #11.
- **Occurrence-data-guided compound curation**: `scripts/compound-review.mts` runs the real splitter over every corpus lemma with unigram-frequency evidence and emits ranked blacklist (splitting-but-lexicalized) and whitelist (not-splitting-but-compound) candidates for manual review. First curated pass applied: derivational-suffix rule rejects splits whose right part is an agent-noun/adverb/diminutive/participle suffix (`-ari`, `-leg/-lega`, `-lingur`, `-andi`) — e.g. `kennari` no longer splits to `kenna + ari`, `ágætlega` not to `ágætur + lega`; ~30 names and junk derivations (forseti, margrét, guðmundur, mistök, ...) added to the never-split list; and transparent compounds that fail algorithmic splitting (a part is not a dictionary word form) are force-split with explicit part lemmas — `samgöngur` → `ganga`, `handtaka` → `taka`, `fíkniefni` → `efni`, `samgöngumál` → `mál`. Benchmark overindexing metrics (compoundsFound, uniqueLemmas, ambiguityRate) dropped across all corpora.
- **"á" after pronoun subject resolves to `eiga`** (Disambiguator): the `after_pronoun` preference rule was structurally dead — it matched the preferred candidate on `lemma === "á" && pos === "so"`, but the verb reading's lemma is `eiga`, so it never fired and "Ég á bíl" / "Hann á hest" indexed the preposition. Rules now support `preferLemma` ("á" → "eiga"); the SVO rule accepts pronoun subjects (Ég, Hann, Hún carry `fn` + `nf` morph) instead of requiring a noun reading, with a noun-only case fallback ("mig" stays accusative); and a verb-dominant previous word (BÍN noun homographs of "fer", "búa") no longer masquerades as a subject — fixing "Ég fer á fjallið" → `á` as a bonus. The `before_noun` rule stays dead by design: reviving it (prefer preposition before any capitalized object) regresses "Barnið á Leikfangið", and preposition+case government already covers its cases. Closes #12.

### Changed

- **`lemmatize()` returns `[]` for non-word tokens** (whitespace, punctuation); digit tokens still pass through. Closes #5.
- **Tokenizer hygiene in `extractIndexableLemmas`/`buildSearchQuery`**: standalone `%` never indexed; hyphenated/colon numerics (dates, times), URLs, emails, domains and other non-word tokens behave like plain numbers — dropped by default, indexable with `includeNumbers: true`; hyphen-joined repeated inflected forms decompose like their space-separated equivalent (`börnin-börnin` → `barn`). Closes #9.
- **Stopword filtering is robust to lemmatization**: `ekki` and `var` added to `STOPWORDS_IS`; in simple mode the surface token's own stopword status now drops lemmatization escapes (`er`→`vera`, `sem`→`semja`, `á`→`eiga`, `hún`→`húnn`). A stopwords-only sentence indexes nothing. Closes #8.
- **Data rebuild drops proper-noun-only lemma readings** that collide with common word forms (`Skólinn` the school name no longer makes `skólinn` its own lemma; `skólann`/`skólanum`/`skólans` → `skóli`). Lemmas with a real common source (`á` the river, `hestur`) are preserved. Closes #3.

## [0.11.0] - 2026-03-19

### Added

- **Subject-verb-object disambiguation rule**: Resolves verb/preposition ambiguity for "á" when preceded by a nominative noun or proper name. Previously only pronoun subjects (ég, hann, hún) triggered the verb "eiga" reading; now noun subjects work too: "Barnið á leikfangið" → eiga, "Jón á þrjá hesta" → eiga, "Konráð á buxurnar" → eiga.
- **`inferCaseFromSuffix()`**: Infers grammatical case from Icelandic definite article suffixes (-inn, -inu, -innar, etc.), enabling case-aware disambiguation even with the compact core binary that lacks morph case data.
- **`applySubjectVerbRule()`**: New grammar rule export for direct use.
- Test suite: `tests/subject-verb-disambiguation.test.ts` (17 tests).

### Changed

- Grammar rule pipeline now runs SVO rule before preposition+case rule.
- Adjectives and numerals recognized as noun phrase heads in SVO rule, handling "Pabbi á stóran bát" and "Jón á þrjá hesta".
- `applyGrammarRules()` accepts optional `nextWord` raw string for suffix-based case inference fallback.
- `GrammarLemmatizerLike` interface extended with optional `lemmatizeWithMorph`.

## [0.10.0] - 2026-02-02

### Added

- **Search result highlighting**: New `highlight(query, document, lemmatizer)` function finds and marks query matches across inflections
  - Returns `TextSegment[]` with `text` and `highlight` boolean for custom rendering
  - Matches work across word forms: searching "hestur" highlights "Hestarnir"
- **Snippet extraction**: New `extractSnippets(query, document, lemmatizer, options)` for long documents
  - Extracts best matching fragments ranked by match density
  - Options: `snippetWords` (default 15), `maxSnippets` (default 3), `ellipsis` (default "…")
  - Respects sentence boundaries when possible
  - Returns `Snippet[]` with `text`, `segments`, `score`, and character offsets
- `ProcessedToken.span` now includes character offsets when `includeOffsets: true`
- New exports: `highlight`, `extractSnippets`, `TextSegment`, `HighlightResult`, `HighlightOptions`, `Snippet`, `SnippetOptions`, `SnippetResult`, `TokenSpan`

### Changed

- Requires `tokenize-is@0.2.0` which adds offset tracking through the tokenization pipeline

## [0.9.0] - 2026-02-01

### Added

- **Suffix stripping for foreign names**: Foreign names with Icelandic case endings are now indexed with their base form. Searching for "Simon" finds documents containing "Simons" (genitive), "Obama" finds "Obamas", etc.
- New `stripUnknownSuffixes` option in `ProcessOptions` (default: `true`)
- IGC-2024 HuggingFace corpus test harness for coverage testing

### Changed

- Extended suffix list with genitive `-s` and other common Icelandic case endings
- Suffix stripping only applies to words not found in BIN (prevents overindexing)

## [0.8.0] - 2026-02-01

### Added

- **Hyphen splitting for unknown words**: Unknown hyphenated tokens like "COVID-sýking" now index both parts separately, improving recall for loanword compounds
- **Search UX test suite**: 30+ tests validating real-world Icelandic search scenarios (inflection matching, compound search, verb conjugation)
- README "Background" section explaining the Icelandic search ecosystem gap

### Fixed

- Search for partial terms in hyphenated words (e.g., "COVID" now finds "COVID-sýking")

## [0.7.0] - 2026-02-01

### Added

- **Token normalization for non-word types**: Pipeline now indexes rich token types from tokenize-is:
  - Phone numbers: `+3545551234` (with country code prefix)
  - Emails: lowercase normalized
  - URLs/domains: preserved or lowercased
  - Dates: ISO format `2024-03-15`
  - Times: `HH:MM` or `HH:MM:SS`
  - Timestamps: ISO format
  - SSN (kennitala): `010130-2989` (with dash)
  - Amounts: `100 USD` (value + currency)
  - Measurements: `15 m` (value + unit)
  - Percentages: `25%` (with suffix)
  - Hashtags: `#iceland` (keeps prefix, lowercased)
  - Usernames: `@jokull` (keeps prefix, lowercased)
- `normalizeToken` export for custom token handling
- Type indicators preserved to prevent over-indexing (searching "iceland" won't match "#iceland")

## [0.6.0] - 2026-01-31

### Added

- `buildSearchQuery` helper to normalize user queries into boolean groups
- `SearchQueryOptions` and `SearchQueryResult` exports for query building
- README guidance for backend-agnostic query normalization
- Test coverage for query building scenarios

## [0.5.0] - 2026-01-31

### Added

- Bloom filter known-lemma lookup for compound splitting to reduce memory footprint
- IFD/IGC gold-eval utilities and GreynirEngine comparison scripts (local benchmarks)

### Changed

- Core-only unknown-word suffix fallback for improved recall on rare inflections
- Morph lookup caching in disambiguator to reduce repeated morph queries
- README positioning updated for search indexing vs full parsing tradeoffs

## [0.4.0] - 2026-01-30

### Added

- Core binary build (~9–11 MB) for browser/edge use: `data-dist/lemma-is.core.bin`
- Core sweep/eval tools to quantify size vs recall tradeoffs (`scripts/benchmark/core-sweep.ts`, `scripts/benchmark/core-eval.ts`)

### Changed

- Core binary is now the default in docs and demo; full binary remains available
- `build:core` now generates the ~20 MB memory target core pack (top 350k word forms)
- Pipeline now caches lemmas per pass to avoid repeated lookups
- Bench scripts accept `LEMMA_IS_DATA` to compare core/full binaries

### Removed

- `usePhraseRules` option (no-op placeholder)

## [0.3.0] - 2025-01-30

### Added

- **Noun-after-preposition disambiguation rule**: Words following prepositions are now correctly identified as nouns when their grammatical case matches what the preposition governs
  - Example: "til fundar" now correctly resolves "fundar" as noun "fundur" (genitive), not verb "funda"
  - Rule only applies when the previous word is unambiguously a preposition, avoiding false positives like "við fórum" (pronoun + verb)
- New exports: `applyNounAfterPrepositionRule`, `GrammarLemmatizerLike`
- Comprehensive test coverage for the new disambiguation rule

### Changed

- **Redesigned test.html demo** with visual decision flow:
  - Summary metrics showing indexed terms, compound expansions, and ejections
  - Four-tab interface: Word Flow, Index Terms, Ejections, Expansions
  - Visual indicators for disambiguation rules (grammar, bigram, fallback)
  - Color-coded badges and strikethrough for rejected candidates
- `applyGrammarRules()` now accepts an optional lemmatizer parameter for noun-after-preposition lookups

### Fixed

- "til fundar" and similar preposition + genitive noun patterns now disambiguate correctly

## [0.2.3] - 2025-01-29

### Fixed

- README examples for Node.js usage

## [0.2.0] - 2025-01-29

### Added

- Morphological features (case, gender, number) in binary format v2
- Grammar-based disambiguation using case government rules
- `lemmatizeWithMorph()` method for accessing morphological information

### Changed

- Simplified lemmatizer by removing bigram/unigram frequency data from core lookup
- Binary format upgraded to v2 with morphological feature encoding

## [0.1.0] - 2025-01-28

### Added

- Initial release
- Binary lemmatizer with BÍN dictionary data
- Compound word splitting
- Stopword filtering (contextual and static)
- Bigram-based disambiguation
- Browser and Node.js support
