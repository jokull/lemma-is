# lemma-is

Fast Icelandic lemmatization for JavaScript. Built for search indexing.

```typescript
import { BinaryLemmatizer, extractIndexableLemmas, buildSearchQuery, highlight } from "lemma-is";

lemmatizer.lemmatize("börnin");   // → ["barn"]
lemmatizer.lemmatize("keypti");   // → ["kaupa"]
lemmatizer.lemmatize("hestinum"); // → ["hestur"]

// Full pipeline for search
extractIndexableLemmas("Börnin keypti hestinn", lemmatizer);
// → ["barn", "kaupa", "hestur"]

// Query normalization (backend-agnostic)
buildSearchQuery("bílaleigur", lemmatizer);
// → { groups: [["bílaleiga"]], query: "bílaleiga" }
```

## The Problem

Icelandic is heavily inflected. A single noun like "hestur" (horse) has 16 forms:

```
hestur, hest, hesti, hests, hestar, hesta, hestum, hestanna...
```

If a user searches "hestur" but your document contains "hestinum", they won't find it—unless you normalize both to the lemma at index time.

## Background

Icelandic is underserved in the search ecosystem:

- **PostgreSQL** has no Icelandic stemmer ([Snowball](https://snowballstem.org/) doesn't support it)
- **Elasticsearch** has no Icelandic analyzer in its [36 built-in languages](https://www.elastic.co/guide/en/elasticsearch/reference/current/analysis-lang-analyzer.html)
- **Algolia** lists Icelandic but only provides basic plurals—no morphological analysis
- **Existing Icelandic NLP tools** ([Greynir](https://github.com/mideind/GreynirPackage), [Nefnir](https://github.com/jonfd/nefnir)) are Python-only

For comparison, Finnish has [Voikko](https://voikko.puimula.org/) with PostgreSQL and Elasticsearch plugins. Icelandic has had nothing equivalent—until now.

lemma-is is the first npm package providing Icelandic lemmatization for search. It embeds the [BÍN](https://bin.arnastofnun.is/) morphological database and runs anywhere JavaScript runs.

## Why lemma-is?

GreynirEngine remains the gold standard for **sentence parsing** and grammatical analysis in Icelandic. But full parsing is not forgiving: if a sentence doesn't parse, you don't get disambiguated lemmas. That makes it a poor fit for messy, real‑world search indexing where recall matters.

GreynirEngine also exposes a non‑parsing lemmatizer via its `bintokenizer`/`simple_lemmatize` pipeline, which can return all possible lemmas for a token. This is more forgiving but **overindexes heavily** without sentence‑level disambiguation.

lemma-is targets this gap: high‑recall lemmatization for search, tolerant of noise, with light disambiguation and compound splitting, and it runs anywhere JavaScript runs.

Measured on the Icelandic Frequency Dictionary (IFD), every lemma returned counted against the gold lemma:

| | lemma-is core | lemma-is full | GreynirEngine (BÍN lookup) |
|---|---|---|---|
| **Runtime** | Node, Bun, Deno, browser | Node, Bun, Deno | Python |
| **Lookup speed** | ~64M words/min | ~51M words/min | ~13.3K words/min |
| **Recall (IFD)** | 98.3% | 98.6% | 81.4% (parsed-only) |
| **Avg candidates** | 1.58 | 1.57 | 1.0 |
| **Overindexing (extraRate)** | 0.376 | 0.374 | 0.186 |
| **Memory (load)** | ~9 MB | ~110 MB | ~417 MB RSS |
| **Parse failures** | n/a | n/a | 27% (sample) |
| **Disambiguation** | Grammar rules | Bigrams + grammar rules | Full grammar + BÍN |
| **Use case** | Search indexing | Search indexing | NLP analysis |

The IFD corpus is at `https://repository.clarin.is/repository/xmlui/handle/20.500.12537/36`.
GreynirEngine numbers are from full sentence parsing on a 1,000-sentence IFD sample; parse failures and tokenization mismatches lower its measured recall. The bintokenizer-based lemmatizer is more forgiving but overindexes heavily when all lemmas are kept.

Lemma recall is not search recall. How often a query finds the documents it should is measured separately, see [Which model on which hardware](#which-model-on-which-hardware) and [`EXPERIMENTS.md`](./EXPERIMENTS.md).

### The Trade-off

lemma-is returns **all possible lemmas** for ambiguous words:

```typescript
lemmatizer.lemmatize("á");
// → ["á", "eiga", "ær"]
// Preposition "on" or noun "river", verb "owns", noun "ewe" (dative)
```

GreynirEngine parses the sentence to return the single correct interpretation. For search, returning all candidates is often better—you'd rather show an extra result than miss a relevant document.

## Installation

```bash
npm install lemma-is
```

## Quick Start

```typescript
import { readFileSync } from "fs";
import { BinaryLemmatizer, extractIndexableLemmas } from "lemma-is";

// Load the core binary (~9 MB, best for browser/edge)
const buffer = readFileSync("node_modules/lemma-is/data-dist/lemma-is.core.bin");
const lemmatizer = BinaryLemmatizer.loadFromBuffer(buffer);

// Basic lemmatization
lemmatizer.lemmatize("börnin");  // → ["barn"]
lemmatizer.lemmatize("fóru");    // → ["fara", "fóra"]

// Full pipeline for search indexing
const lemmas = extractIndexableLemmas("Börnin fóru í bíó", lemmatizer);
// → ["barn", "fara", "fóra", "í", "bíó"]
```

## Defaults, Output, and Tuning

lemma-is has sensible defaults for search indexing — but the defaults are a *tradeoff*, and it pays to know what they produce before you ship. The short version:

- **What you get:** every plausible lemma of every word (recall first — an ambiguous word indexes all its readings, except the ones nobody uses), compounds split into their parts, stopwords dropped, number-like tokens skipped. A document with "Ég á bíl" indexes `eiga` and `bíl`; a search for "eiga" finds it.
- **What it costs:** memory (pick your binary) and some overindexing (ambiguous words add readings that aren't the intended sense).
- **If you want to tweak:** the pipeline flags, compound splitter mode, and curated lists below.

### What the defaults produce

`extractIndexableLemmas(text, lemmatizer, { removeStopwords: true })` gives you:

- **All plausible lemmas of ambiguous words.** `"á"` reads as `á` (on, river) and `eiga` (owns). This is deliberate — you'd rather show an extra result than miss a relevant document. See `indexAllCandidates` if you want precision instead.
- **No readings that exist only on paper.** `"á"` is also the dative of `ær` (ewe) and `"hún"` a form of `húnn` (doorknob). `lemmatize()` still returns them, the index skips them. Set `rareReadings: true` to keep them.
- **Names only from capitalized words.** `"Einar"` indexes the name, `"einar"` does not. Queries match either way, since people type names in lowercase.
- **Compound splits.** `húsnæðislán` indexes `húsnæði` + `lán` too, so a search for "lán" finds mortgage documents.
- **No function words** (`í`, `er`, `með`, ...) — see `useContextualStopwords` for a smarter variant.
- **No numbers/URLs/emails/dates** — skipped unless you set `includeNumbers: true`.
- **Unlisted compounds get a lemma.** Icelandic makes new compounds all the time and no dictionary keeps up. A compound inflects like its last part, so `vindorkuverkefna` becomes `vindorkuverkefni`.
- **Other unknown word forms** fall back to real dictionary lemmas (never the stripped string itself) — a word that still resolves to nothing is returned unchanged.

### Which model on which hardware

What you index should not depend on the hardware. Every tier returns the same kinds of terms; a smaller model only knows fewer rare words. Two binaries ship in `data-dist/`, and you can build the others in half a minute.

| Model | File / gzip | Memory | Query recall¹ | Same, 1980s fiction² | Use for |
|---|---|---|---|---|---|
| 200k forms (build it) | 5.3 / 1.8 MB | 5 MB | 98.6% | 96.2% | Browser, small edge workers |
| **`lemma-is.core.bin`** (350k forms) | 9.1 / 2.7 MB | 9 MB | 98.9% | 97.8% | Browser, edge, serverless |
| All forms, no bigrams or morphology (build it) | 33 / 9.1 MB | 32 MB | 99.1% | 99.4% | Servers with little memory |
| **`lemma-is.bin`** | 115 / 32 MB | 110 MB | 99.1% | 99.4% | Servers; needed for `morph` data and bigram disambiguation |

¹ Mean share of the relevant sentences a one-word query finds, over 4,240 queries on held-out news and government text (GreynirCorpus dev and test). ² The same over 7,915 queries on held-out IFD documents. Method: `scripts/benchmark/retrieval-eval.ts`.

If the all-forms model indexes the same terms at a third of the memory, why is there a full one? Case, gender and number drive the grammar rules behind `disambiguated`, and the bigrams break ties. Indexing every candidate needs neither.

Which terms to index is a question of index size, not of model memory:

| Index | Terms per word | Speed³ | Choose it when |
|---|---|---|---|
| Best guess only (`indexAllCandidates: false`) | ≤ 1 | — | Index size matters more than recall; it loses 11–12 points of recall on IFD |
| All candidates | ~1.4 | ~500k words/s | You do not need parts of compounds to match |
| **All candidates + compound parts** | ~1.6 | ~180k words/s | Default choice for search |

³ One Apple Silicon core, news text, including tokenization.

```bash
pnpm build:core --forms 200000 --output data-dist/lemma-is.core.200k.bin
pnpm build:core --forms 9000000 --output data-dist/lemma-is.all.bin
```

`loadFromBuffer` reads a Node `Buffer` or `ArrayBuffer` in place:

```typescript
import { readFileSync } from "fs";
import { BinaryLemmatizer } from "lemma-is";

const lemmatizer = BinaryLemmatizer.loadFromBuffer(
  readFileSync("node_modules/lemma-is/data-dist/lemma-is.bin")
);
```

Do not pass `buffer.buffer.slice(...)`, which earlier versions of this README recommended. `ArrayBuffer.prototype.slice` copies, so the model is in memory twice while it loads.

### Tuning the pipeline

All pipeline handles accept `removeStopwords`, and:

- `useContextualStopwords: true` — drop stopwords only in their function-word sense. `"Ég á bíl"` keeps `eiga` (verb), `"Bókin er á borðinu"` still drops `á` (preposition). Off by default (simple surface-form stopword list).
- `indexAllCandidates: false` — index only the disambiguated best guess instead of every candidate lemma. Tighter index, misses ambiguous readings.
- `rareReadings: true` — also index readings that do not occur in modern text (`á` → `ær`).
- `names: "always"` — also index name readings of lowercase words (`einar` → `Einar`). `buildSearchQuery` and `highlight` always do this for the query.
- `includeNumbers: true` — index dates, times, URLs, emails, percents, phone numbers (normalized) instead of skipping them.
- `includeOriginal` — also index the raw surface form alongside its lemmas.
- `bigrams` / `compoundSplitter` — pass the lemmatizer (it implements `BigramProvider`) and/or a `CompoundSplitter` to enable disambiguation and compound splitting.

### Tuning compound splitting

`CompoundSplitter` takes a `KnownLemmaLookup` (see `createKnownLemmaSet` / `createKnownLemmaFilter`) and options:

```typescript
const splitter = new CompoundSplitter(lemmatizer, knownLemmas, {
  mode: "balanced",      // "aggressive" | "balanced" | "conservative"
  minPartLength: 3,      // shorter parts (e.g. "ís" in "ísland") allowed below 3
  tryLinkingLetters: true, // try removing linking s/u/a at the junction
});
```

The splitter's curated lists are exported and extensible — add your own never-split words or derivational suffixes:

```typescript
import { PROTECTED_LEMMAS, DERIVATIONAL_SUFFIX_LEMMAS, PRODUCTIVE_PREFIXES, NEVER_PART_LEMMAS } from "lemma-is";
PROTECTED_LEMMAS.add("mittfirnarnafn");        // stop splitting a word
DERIVATIONAL_SUFFIX_LEMMAS.add("lingur");      // never split before these
PRODUCTIVE_PREFIXES["sam"] = null;             // strip a prefix; index its lemma (or nothing)
NEVER_PART_LEMMAS.add("lagi");                 // never index this lemma as a constituent
```

(These curated lists are shared module state — mutating them affects every splitter in the process.)

### Handle reference

Everything above, in one place:

| Handle | Returns |
|---|---|
| `lemmatizer.lemmatize(word, opts?)` | `string[]` — all candidate lemmas (with unknown-form fallback); `opts`: `wordClass`, `names`, `rareReadings` |
| `lemmatizer.lemmatizeWithPOS(word)` | `{ lemma, pos, isName?, isRare? }[]` — candidates with word class |
| `lemmatizer.lemmatizeWithMorph(word)` | `{ lemma, pos, morph }[]` — plus case/gender/number |
| `lemmatizer.isKnown(word)` | `boolean` — word form is listed in this binary. The core binary leaves out compounds it can resolve itself, so check `isCompound` too |
| `lemmatizer.isCompound(word)` | `boolean` — unlisted, but resolves through its last part |
| `lemmatizer.getAllLemmas()` | `string[]` — every lemma, for building `CompoundSplitter` lookups |
| `processText(text, lemmatizer, opts)` | `ProcessedToken[]` — per-token lemmas, disambiguated guess, confidence, compound splits |
| `extractIndexableLemmas(text, lemmatizer, opts)` | `Set<string>` — unique indexable lemmas (stopwords/compounds applied) |
| `extractDisambiguatedLemmas(text, lemmatizer, bigrams, opts)` | `Set<string>` — one best-guess lemma per token, bigram-disambiguated |
| `buildSearchQuery(text, lemmatizer, opts)` | `{ groups, query }` — for backend query construction |
| `highlight(query, text, lemmatizer, opts?)` | `HighlightResult` — segments with match spans |
| `extractSnippets(query, text, lemmatizer, opts?)` | `SnippetResult` — ranked, non-overlapping snippets |

## Features

### Morphological Features

The binary includes case, gender, and number for each word form:

```typescript
lemmatizer.lemmatizeWithMorph("hestinum");
// → [{ lemma: "hestur", pos: "no", morph: { case: "þgf", gender: "kk", number: "et" } }]
// dative, masculine, singular
```

### Grammar-Based Disambiguation

Shallow grammar rules use Icelandic case government to disambiguate prepositions:

```typescript
import { Disambiguator } from "lemma-is";

// BinaryLemmatizer implements BigramProvider, so the same instance
// supplies both the lemmatizer and the bigram frequencies
const disambiguator = new Disambiguator(lemmatizer, lemmatizer, { useGrammarRules: true });

// "á borðinu" - borðinu is dative, á governs dative → preposition
disambiguator.disambiguate("á", null, "borðinu");
// → { lemma: "á", pos: "fs", resolvedBy: "grammar_rules" }
```

### Compound Splitting

Icelandic forms long compounds. Split them for better search coverage:

```typescript
import { CompoundSplitter, createKnownLemmaFilter } from "lemma-is";

const knownLemmas = createKnownLemmaFilter(lemmatizer.getAllLemmas());
const splitter = new CompoundSplitter(lemmatizer, knownLemmas);

splitter.split("landbúnaðarráðherra");
// → { isCompound: true, parts: ["landbúnaður", "ráðherra", "land", "búnaður"] }
// "agriculture minister" — constituents that are compounds themselves are
// decomposed further (bounded depth), and the intermediate lemma is kept

splitter.split("lögreglustjóraembættin");
// → parts: ["lögreglustjóri", "embætti", "lögregla", "stjóri"]
```

Parts are always headwords. Inflected forms decompose via their headword, so every
form of a compound yields the same parts, and the constituent readings are selected,
not accumulated: the tail of a noun is a noun (`stjóri`, never the verb `stjóra`), a
genitive first part resolves to its noun (`vaxta-` → `vöxtur`), and rare homographs
of a constituent's surface string (`stjór`, `herri`) are dropped by corpus frequency.

A preposition or particle in front of a simple word makes a new word, not a compound:
`viðtal` (interview) is not indexed under `tal`, nor `fyrirtæki` (company) under `tæki`.
Given names and patronymics stay whole.

### Full Pipeline

For production indexing, combine everything:

```typescript
import { extractIndexableLemmas, CompoundSplitter, createKnownLemmaSet } from "lemma-is";

const knownLemmas = createKnownLemmaSet(lemmatizer.getAllLemmas());
const splitter = new CompoundSplitter(lemmatizer, knownLemmas);

const text = "Ríkissjóður stendur í blóma ef milljarða arðgreiðsla er talin með.";

const lemmas = extractIndexableLemmas(text, lemmatizer, {
  bigrams: lemmatizer,
  compoundSplitter: splitter,
  removeStopwords: true,
});

// Indexed: ríkissjóður, ríki, sjóður, standa, blómi, milljarður,
//          arðgreiðsla, arður, greiðsla, telja
// Stopwords removed: í, ef, er, með
```

A search for "sjóður" or "arður" now finds this document.

## Query Normalization (Backend-Agnostic)

Use the same lemmatization pipeline for **search queries** as for documents.
The helper returns grouped terms plus a boolean query string:

```typescript
import { buildSearchQuery } from "lemma-is";

const { groups, query } = buildSearchQuery("bílaleigur", lemmatizer, {
  removeStopwords: true,
});

// groups: [["bílaleiga"]]
// query: "bílaleiga"
```

You can swap operators to match your backend:

```typescript
// SQLite FTS5 prefers AND/OR
const sqlite = buildSearchQuery("við fórum í bíó", lemmatizer, {
  removeStopwords: true,
  andOperator: " AND ",
  orOperator: " OR ",
});

// Elasticsearch can use `groups` to build a bool query
// (OR within a group, AND across groups)
```

## PostgreSQL Full-Text Search (Example)

PostgreSQL has no built-in Icelandic stemmer. Use lemma-is to pre-process:

```typescript
const lemmas = extractIndexableLemmas(text, lemmatizer, { removeStopwords: true });

await db.query(
  `INSERT INTO documents (title, body, search_vector)
   VALUES ($1, $2, to_tsvector('simple', $3))`,
  [title, body, Array.from(lemmas).join(" ")]
);
```

Use the `simple` configuration—it lowercases but doesn't stem, since our lemmas are already normalized.

**Important:** Don't use PostgreSQL's `unaccent` extension for Icelandic. Characters like á, ö, þ, ð are distinct letters, not accented variants.

For queries:

```typescript
const { query } = buildSearchQuery(userQuery, lemmatizer, { removeStopwords: true });
const sql = `SELECT * FROM documents WHERE search_vector @@ to_tsquery('simple', $1)`;
await db.query(sql, [query]);
```

For BM25 ranking via [pg_textsearch](https://github.com/timescale/pg_textsearch), see [`examples/pg-textsearch-bm25`](examples/pg-textsearch-bm25) — a Docker-based comparison of `ts_rank` vs BM25 with and without lemmatization.

## Highlighting Search Results

After finding matching documents, highlight the query terms in the original text:

```typescript
import { highlight } from "lemma-is";

const result = highlight("hestur", "Hestarnir eru á beitinni.", lemmatizer);
// result.matchCount = 1
// result.segments = [
//   { text: "Hestarnir", highlight: true },
//   { text: " eru á beitinni.", highlight: false }
// ]
```

The highlight function lemmatizes both query and document, finding matches across inflections. "hestur" matches "Hestarnir" because both normalize to the lemma "hestur".

Render the segments however fits your UI:

```typescript
// React example
result.segments.map((seg, i) =>
  seg.highlight ? <mark key={i}>{seg.text}</mark> : seg.text
);

// HTML string
result.segments.map(seg =>
  seg.highlight ? `<mark>${seg.text}</mark>` : seg.text
).join("");
```

### Snippet Extraction

For long documents, extract the most relevant snippets instead of highlighting the entire text:

```typescript
import { extractSnippets } from "lemma-is";

const doc = `Langt áður fyrr bjó maður á bæ. Hestarnir voru margir og góðir.
Þeir gengu á fjöllum. Maðurinn unni hestunum sínum mjög.`;

const result = extractSnippets("hestur", doc, lemmatizer, {
  snippetWords: 10,   // ~10 words per snippet
  maxSnippets: 3,     // up to 3 snippets
  ellipsis: "…",      // truncation marker
});

// result.totalMatches = 2
// result.snippets[0] = {
//   text: "…Hestarnir voru margir og góðir.…",
//   segments: [
//     { text: "…", highlight: false },
//     { text: "Hestarnir", highlight: true },
//     { text: " voru margir og góðir.…", highlight: false }
//   ],
//   score: 11,  // match density score
//   start: 32,  // offset in original
//   end: 64
// }
```

Snippets are ranked by match density and selected to avoid overlap. Use `segments` for custom rendering or `text` for display.

## Limitations

This is an early effort with known limitations.

### File Size

The full binary is 115 MB and suits servers that load it once. On Cloudflare Workers it does not leave room for anything else under the 128 MB limit, and a browser should not download it. Use the core binary there. See [Which model on which hardware](#which-model-on-which-hardware).

### Unknown Form Fallback

When a word form is missing from the model (below the core model's cutoff, or a BÍN gap like `skógs`) and is not a compound with a known last part, `lemmatize()` strips common inflectional endings and re-looks-up the stem — `skógs` → `skógur`, `kýrnanna` → `kýr`, `óxum` → `vaxa`. Only real dictionary lemmas are returned; the stripped string itself is never a lemma. A word that still resolves to nothing returns itself unchanged (callers can detect this as `result[0] === input`).

### Compact Builds (Browser/Edge)

`pnpm build:core` makes the core binary from the full one. It keeps the most frequent word forms, fills up with the remaining inflections of common words, and leaves out compounds the runtime resolves on its own. It has no bigrams, case, gender or number.

### Not a Parser

This is a lookup table with shallow grammar rules, not a grammatical parser. It doesn't understand sentence structure, named entities, or semantic meaning. The grammar rules help with common patterns but can't handle all disambiguation.

For applications needing full grammatical analysis, use [GreynirEngine](https://github.com/mideind/GreynirEngine).

### Disambiguation Limits

Bigram disambiguation only works when the word pair exists in corpus data. Without context, ambiguous words return all candidates:

```typescript
lemmatizer.lemmatize("á");
// → ["á", "eiga", "ær"] — preposition "on", verb "owns", noun "ewe" (dative)
```

For search indexing, use `indexAllCandidates: true` (the default) to index all lemmas.

### No Query Expansion

You can go word → lemma but not lemma → words. If you need to show all inflected forms of a lemma, you'll need to build a reverse mapping from BÍN data.

## Data

Single binary file containing:
- 343K lemmas from BÍN
- 3.70M word form mappings
- 414K bigram frequencies
- Morphological features per word form
- Which readings are names, and which do not occur in modern text

The exact BÍN snapshot, build commands, counts, sizes, and output hashes are
recorded in [`BINARY_DATA_MANIFEST.json`](./BINARY_DATA_MANIFEST.json).

### Building Data

```bash
# 1. Download KRISTINsnid.csv.zip from https://bin.arnastofnun.is/ and extract it to data/
# 2. Download the UD_Icelandic-GC treebank to data/ud/GC (evidence for rare readings)
pnpm build:binary   # data-dist/lemma-is.bin
pnpm build:core     # data-dist/lemma-is.core.bin, from the full one
```

## Development

```bash
pnpm test           # run tests
pnpm build          # build dist/
pnpm typecheck      # type check
```

## Acknowledgments

- **[BÍN](https://bin.arnastofnun.is/)**, the Database of Icelandic Morphology, edited by Kristín Bjarnadóttir at the Árni Magnússon Institute for Icelandic Studies. The binaries are built from its Kristín format (Kristínarsnið), whose grades, register labels and cross-references are what tell a rare reading from a common one and tie spelling variants together. CC BY-SA 4.0.
- **[beygir](https://github.com/yrda-is/beygir)** by Haukur Páll Hallvarðsson, which fits all of BÍN in 13 MB. Reading it is why lemma-is moved to the Kristín format. No beygir code is used here.
- **[GreynirCorpus](https://github.com/mideind/GreynirCorpus)** by Miðeind, through the [UD_Icelandic-GC](https://github.com/UniversalDependencies/UD_Icelandic-GC) treebank (CC BY-SA 4.0). Its training split decides which readings count as rare; the other splits, [UD_Icelandic-PUD](https://github.com/UniversalDependencies/UD_Icelandic-PUD), [UD_Icelandic-Modern](https://github.com/UniversalDependencies/UD_Icelandic-Modern) and the Icelandic Frequency Dictionary are used for evaluation only.
- **[Miðeind](https://mideind.is/)** — GreynirEngine and foundational Icelandic NLP work
- **[tokenize-is](https://github.com/axelharri/tokenize-is)** — Icelandic tokenizer

## License

MIT for the code.

### Data License (BÍN)

The linguistic data is derived from [BÍN](https://bin.arnastofnun.is/) © Árni Magnússon Institute for Icelandic Studies.

**By using this package, you agree to BÍN's conditions:**
- Credit the Árni Magnússon Institute in your product
- Do not redistribute the raw data separately
- Do not publish inflection paradigms without permission

Full terms: [BÍN License Conditions](https://bin.arnastofnun.is/DMII/LTdata/conditions/)
