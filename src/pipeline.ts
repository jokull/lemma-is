/**
 * Unified text processing pipeline integrating tokenize-is with lemmatization.
 *
 * Provides proper tokenization that handles Icelandic-specific patterns
 * (abbreviations, dates, times, etc.) before lemmatization.
 */

import { tokenize, type Token, type TokenSpan } from "tokenize-is";
import { Disambiguator, type DisambiguatedToken } from "./disambiguate.js";
import { CompoundSplitter, type CompoundSplit } from "./compounds.js";
import { STOPWORDS_IS, isContextualStopword, isStopword } from "./stopwords.js";
import { normalizeToken } from "./normalizers.js";
import type { LemmatizerLike, BigramProvider } from "./types.js";

/**
 * Token kinds that should be lemmatized.
 */
const LEMMATIZABLE_KINDS = new Set(["word"]);

/**
 * tokenize-is reads all-caps acronyms (BBC, WOW, FH) as chemical formulas.
 * Those without digits are indexed as words; H2O and CO2 are kept verbatim.
 */
const MOLECULE_KIND = "molecule";

/**
 * Token kinds that represent named entities (skip lemmatization).
 */
const ENTITY_KINDS = new Set(["person", "company", "entity"]);

/**
 * Token kinds to skip entirely (not useful for indexing).
 */
const SKIP_KINDS = new Set([
  "punctuation",
  "s_begin",
  "s_end",
  "s_split",
  "unknown",
]);

// Word tokens must contain at least one Icelandic letter; the tokenizer
// occasionally classifies stray punctuation (e.g. "%" in "10.5%") as words.
const HAS_ICELANDIC_LETTER = /[a-záéíóúýþæöð]/i;

/**
 * Non-word token kinds that behave like numbers for indexing: dropped unless
 * includeNumbers is set, consistent with plain number tokens. This covers
 * dates, times, amounts, percentages, phone numbers, and opaque blobs
 * (URLs/emails/domains) — none of which lemmatize or match Icelandic word
 * queries. Set includeNumbers to index them (e.g. contact-info search).
 */
const NUMBER_LIKE_KINDS = new Set([
  "date",
  "dateabs",
  "daterel",
  "time",
  "timestamp",
  "timestampabs",
  "timestamprel",
  "ssn",
  "amount",
  "measurement",
  "percent",
  "year",
  "telno",
  "url",
  "email",
  "domain",
]);

/**
 * Icelandic case suffixes to strip from unknown words (longest first).
 * Ordered by length to prefer longer matches.
 */
/** "umhverfis- og samgöngunefnd": dangling head, conjunction, full word. */
const COORDINATION_TOKEN = /^(\S+)-\s+(og|eða|né)\s+(\S+)$/iu;
/** Shortest tail of the full word tried when reconstructing the head's word. */
const MIN_COORDINATION_TAIL = 3;

const UNKNOWN_SUFFIXES = [
  // Definite + case (longest)
  "arinnar", // fem gen def
  "inum", // masc/neut dat def
  "anna", // gen pl def
  "unum", // dat pl def
  "sins", // masc gen def (rarely used on foreign names)
  // Definite
  "inn", // masc nom def
  "ins", // masc/neut gen def
  "ið", // neut nom/acc def
  "in", // fem nom def
  // Case endings (common on foreign names)
  "um", // dat pl / dat sg (rare)
  "ir", // masc nom pl
  "ar", // fem nom pl / masc gen sg
  "ur", // masc nom sg
  "s", // genitive (very common on foreign names: Simons, Obamas)
  "a", // fem acc/dat sg, weak masc acc sg
  "i", // dat sg (weak), masc nom pl (some classes)
];

const MIN_UNKNOWN_WORD_LENGTH = 4;
const MIN_STRIPPED_LENGTH = 2;
const MAX_SUFFIX_STRIPS = 2;

/**
 * A processed token with lemmatization results.
 */
export interface ProcessedToken {
  /** Original token text */
  original: string;
  /** Token kind from tokenize-is */
  kind: string;
  /** Candidate lemmas (for word tokens) */
  lemmas: string[];
  /** Is this a named entity? */
  isEntity: boolean;
  /** Best lemma guess after disambiguation */
  disambiguated?: string;
  /** Disambiguation confidence (0-1) */
  confidence?: number;
  /** Compound split result if applicable */
  compoundSplit?: CompoundSplit;
  /** Lemmas derived from compound parts (if any) */
  compoundLemmas?: string[];
  /** Character offsets in original text (when includeOffsets is true) */
  span?: TokenSpan;
}

/**
 * Options for text processing.
 */
export interface ProcessOptions {
  /** Bigram provider for disambiguation */
  bigrams?: BigramProvider;
  /** Compound splitter for compound word detection */
  compoundSplitter?: CompoundSplitter;
  /** Remove stopwords from results */
  removeStopwords?: boolean;
  /**
   * Use contextual stopword detection (requires POS info).
   * When true, words like "á" are only filtered as stopwords when used
   * as prepositions, not when used as verbs ("eiga") or nouns (river).
   * Default: false (use simple stopword list)
   */
  useContextualStopwords?: boolean;
  /** Include numbers in results */
  includeNumbers?: boolean;
  /**
   * Index all candidate lemmas, not just the disambiguated one.
   * Better recall for search (finds more matches), worse precision.
   * Set to false if you only want the most likely lemma.
   * Default: true
   */
  indexAllCandidates?: boolean;
  /**
   * Try compound splitting even for known words.
   * Useful when BÍN contains the compound but you still want parts indexed.
   * Set to false to only split unknown words.
   * Default: true
   */
  alwaysTryCompounds?: boolean;
  /**
   * Strip Icelandic suffixes from unknown words to find base forms.
   * Useful for foreign names: "Simons" → "simon", "Obamas" → "obama".
   * Default: true
   */
  stripUnknownSuffixes?: boolean;
  /**
   * Include character offsets (start/end) on each token.
   * Useful for highlighting matched terms in original text.
   * Default: false
   */
  includeOffsets?: boolean;
  /**
   * When a form is both a common word and a name ("einar" / "Einar"):
   * - "capitalized": read it as the name only when it is capitalized
   *   (default for documents)
   * - "always": include the name whatever the case, since people type
   *   queries in lowercase (default for buildSearchQuery)
   */
  names?: "always" | "capitalized";
  /**
   * Also index readings that do not occur in modern text ("á" as a form of
   * ær, "hún" as a form of húnn). Default: false
   */
  rareReadings?: boolean;
}

/**
 * Process text through the full pipeline.
 *
 * @param text - Input text
 * @param lemmatizer - Lemmatizer instance
 * @param options - Processing options
 * @returns Array of processed tokens
 */
export function processText(
  text: string,
  lemmatizer: LemmatizerLike,
  options: ProcessOptions = {}
): ProcessedToken[] {
  const {
    bigrams,
    compoundSplitter,
    includeNumbers = false,
    alwaysTryCompounds = true,
    stripUnknownSuffixes = true,
    includeOffsets = false,
    names = "capitalized",
    rareReadings = false,
  } = options;

  // Step 1: Tokenize
  const tokens = tokenize(text, { includeOffsets });

  // Step 2: Process each token
  const results: ProcessedToken[] = [];
  const wordTokens: { index: number; token: Token; sentenceStart: boolean }[] = [];
  let sentenceStart = true;
  const lemmaCache = new Map<string, string[]>();
  /** Suffix-stripped forms offered for unknown words; never dictionary lemmas. */
  const strippedGuesses = new Set<string>();

  const isUnknownLemma = (raw: string, lemmas: string[]): boolean =>
    lemmas.length === 1 && lemmas[0] === raw.toLowerCase();

  /**
   * Try stripping Icelandic suffixes from unknown words.
   * Returns known lemmas if found, otherwise returns the stripped form
   * as a candidate (useful for foreign names like "Simons" → "simon").
   */
  const trySuffixFallback = (raw: string): string[] | null => {
    let current = raw;
    const candidates: string[] = [];

    for (let attempt = 0; attempt < MAX_SUFFIX_STRIPS; attempt++) {
      const lower = current.toLowerCase();
      let bestStripped: string | null = null;

      for (const suffix of UNKNOWN_SUFFIXES) {
        if (!lower.endsWith(suffix)) continue;

        const stripped = current.slice(0, current.length - suffix.length);
        if (stripped.length < MIN_STRIPPED_LENGTH) continue;

        const strippedLemmas = lemmatizer.lemmatize(stripped);

        // If stripped form is known, return those lemmas
        if (!isUnknownLemma(stripped, strippedLemmas)) {
          // Include any candidates we've collected plus the known lemmas
          return [...new Set([...candidates, ...strippedLemmas])];
        }

        // Track the first valid stripped form for this iteration
        if (!bestStripped) {
          bestStripped = stripped;
          // Add the stripped form as a candidate (for foreign names)
          candidates.push(stripped.toLowerCase());
          strippedGuesses.add(stripped.toLowerCase());
        }
      }

      // If we found a stripped form but it's still unknown, try stripping again
      if (!bestStripped || bestStripped.length < MIN_UNKNOWN_WORD_LENGTH) {
        break;
      }

      current = bestStripped;
    }

    // Return collected candidates if any (stripped unknown forms)
    return candidates.length > 0 ? [...new Set(candidates)] : null;
  };

  /**
   * Hyphenated coordination of compounds sharing a tail ("umhverfis- og
   * samgöngunefnd"): tokenize-is yields it as one word token. Resolve it to
   * its full words — the second as written, the first reconstructed from the
   * dangling head plus the shortest tail of the second that makes a
   * dictionary word (umhverfis + nefnd → umhverfisnefnd). Returns null for
   * ordinary tokens; the head alone when nothing reconstructs.
   */
  const coordinationWords = (raw: string): { words: string[]; head: string; tail: string | null } | null => {
    const m = COORDINATION_TOKEN.exec(raw);
    if (!m) return null;
    const [, head, , full] = m;
    const words = [full];
    let tail: string | null = null;
    for (let i = full.length - MIN_COORDINATION_TAIL; i >= 1; i--) {
      const candidate = head + full.slice(i);
      if (lemmatizer.isKnown?.(candidate)) {
        words.unshift(candidate);
        tail = full.slice(i);
        break;
      }
    }
    return { words, head, tail };
  };

  const getLemmas = (raw: string): string[] => {
    // Case matters for names, so "Einar" and "einar" are cached apart.
    const key = raw;
    const cached = lemmaCache.get(key);
    if (cached) return cached;

    const coordination = coordinationWords(raw);
    if (coordination) {
      const { words, head } = coordination;
      // Lemmas of the resolved words; the head's own lemmas only when it
      // could not be reconstructed. Never the raw multi-word token.
      const sources = words.length > 1 ? words : [head, ...words];
      const combined = [...new Set(sources.flatMap((w) => getLemmas(w)))];
      lemmaCache.set(key, combined);
      return combined;
    }

    // Abbreviations keep their period in tokenize-is ("nr.", "hf."); people
    // search both with and without it.
    if (raw.length > 2 && raw.endsWith(".") && !lemmatizer.isKnown?.(raw)) {
      const bare = [key.slice(0, -1).toLowerCase()];
      lemmaCache.set(key, bare);
      return bare;
    }

    const lemmas = lemmatizer.lemmatize(raw, { names, rareReadings });

    // Unknown hyphenated tokens: decompose into parts and lemmatize each.
    // Repeated parts (e.g. "börnin-börnin") behave like their space-separated
    // equivalent ("börnin börnin" → barn); distinct parts (e.g. "COVID-sýking")
    // are kept alongside the raw token for recall.
    if (raw.includes("-") && !lemmatizer.isKnown?.(raw)) {
      const parts = raw.split("-").filter((p) => p.length > 0);
      const partLemmas: string[] = [];
      for (const part of parts) {
        partLemmas.push(...getLemmas(part));
      }
      if (partLemmas.length > 0) {
        const uniqueParts = [...new Set(partLemmas)];
        const repeated = parts.every(
          (p) => p.toLowerCase() === parts[0].toLowerCase()
        );
        const combined = repeated
          ? uniqueParts
          : [...new Set([...lemmas, ...uniqueParts])];
        lemmaCache.set(key, combined);
        return combined;
      }
    }

    // For unknown words, try suffix stripping to find base forms.
    // Must check BOTH isUnknownLemma (returns self) AND !isKnown (not in dictionary)
    // to avoid stripping suffixes from words like "fyrir" that are their own lemma.
    if (
      stripUnknownSuffixes &&
      isUnknownLemma(raw, lemmas) &&
      !lemmatizer.isKnown?.(raw) &&
      !lemmatizer.isCompound?.(raw) &&
      raw.length >= MIN_UNKNOWN_WORD_LENGTH
    ) {
      const fallbackLemmas = trySuffixFallback(raw);
      if (fallbackLemmas) {
        // Include both original lowercased and stripped forms
        const combined = [...new Set([...lemmas, ...fallbackLemmas])];
        lemmaCache.set(key, combined);
        return combined;
      }
    }

    lemmaCache.set(key, lemmas);
    return lemmas;
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    // Skip unwanted tokens
    if (SKIP_KINDS.has(token.kind)) {
      if (token.kind === "s_begin") sentenceStart = true;
      continue;
    }

    // Handle named entities
    if (ENTITY_KINDS.has(token.kind)) {
      results.push({
        original: token.text ?? "",
        kind: token.kind,
        lemmas: [],
        isEntity: true,
        span: token.span,
      });
      continue;
    }

    // Handle word tokens
    const tokenText = token.text ?? "";
    if (token.kind === MOLECULE_KIND && /\d/.test(tokenText)) {
      results.push({
        original: tokenText,
        kind: token.kind,
        lemmas: [tokenText.toLowerCase()],
        isEntity: false,
        span: token.span,
      });
      continue;
    }
    if (LEMMATIZABLE_KINDS.has(token.kind) || token.kind === MOLECULE_KIND) {
      // Non-letter "word" tokens (e.g. "%" in "10.5%") are not words.
      if (!HAS_ICELANDIC_LETTER.test(tokenText)) {
        continue;
      }
      const lemmas = getLemmas(tokenText);

      const processed: ProcessedToken = {
        original: tokenText,
        kind: "word",
        lemmas,
        isEntity: false,
        span: token.span,
      };

      // Try compound splitting
      // - Always if alwaysTryCompounds is set (for better search recall)
      // - Otherwise only if lemmatization returns unknown word
      const isUnknownWord = lemmas.length === 1 && lemmas[0] === tokenText.toLowerCase();

      if (compoundSplitter && (alwaysTryCompounds || isUnknownWord)) {
        // A coordination token ("umhverfis- og samgöngunefnd") splits as
        // its resolved words, never as the raw multi-word string.
        const coordination = coordinationWords(tokenText);
        const splits = (coordination?.words ?? [tokenText])
          .map((w) => compoundSplitter.split(w))
          .filter((s) => s.isCompound);
        if (splits.length > 0) {
          const split = splits.length === 1
            ? splits[0]
            : {
                word: tokenText,
                parts: [...new Set(splits.flatMap((s) => s.parts))],
                indexTerms: [...new Set(splits.flatMap((s) => s.indexTerms))],
                confidence: Math.min(...splits.map((s) => s.confidence)),
                isCompound: true,
              };
          processed.compoundSplit = split;
          // Parts are already lemmas (headwords). Re-lemmatizing them would
          // expand each headword into its homographs (stjóri → stjóra/stjór,
          // heilbrigði → heilbrigður, kerfi → kerfa) — pure index noise.
          // In a coordination the shared tail (nefnd in "umhverfis- og
          // samgöngunefnd") is the generic head of BOTH words; as a part it
          // ORs a bare "nefnd"/"ráðherra" into queries and floods results
          // (EXPERIMENTS.md E1 verdict). Keep the full words and modifiers only.
          const sharedTail = coordination?.tail
            ? new Set(lemmatizer.lemmatize(coordination.tail).map((l) => l.toLowerCase()))
            : null;
          const partLemmas = sharedTail ? split.parts.filter((p) => !sharedTail.has(p)) : [...split.parts];
          processed.compoundLemmas = partLemmas;
          // An unknown word that decomposes is an Icelandic compound, not a
          // foreign name: drop the suffix-stripped guesses the unknown-word
          // fallback added (vindorkuverkefna → "vindorkuverkefn").
          const base = isUnknownWord || !stripUnknownSuffixes
            ? lemmas
            : lemmas.filter(
                (l) => l === tokenText.toLowerCase() || !strippedGuesses.has(l)
              );
          processed.lemmas = [...new Set([...base, ...partLemmas])];
        }
      }

      results.push(processed);
      wordTokens.push({ index: results.length - 1, token, sentenceStart });
      sentenceStart = false;
      continue;
    }

    // Handle non-word tokens with normalization (numbers, dates, URLs, etc.)
    const normalized = normalizeToken(token);
    if (normalized.length > 0) {
      // Numbers/ordinals only included if includeNumbers is set
      if ((token.kind === "number" || token.kind === "ordinal") && !includeNumbers) {
        continue;
      }
      // Number-like tokens (dates, times, amounts, percentages, URLs,
      // emails, ...) are dropped by default, consistent with plain numbers.
      if (!includeNumbers && NUMBER_LIKE_KINDS.has(token.kind)) {
        continue;
      }
      results.push({
        original: token.text ?? "",
        kind: token.kind,
        lemmas: normalized,
        isEntity: false,
        span: token.span,
      });
      continue;
    }

    // Pass through other tokens with no normalization
    results.push({
      original: token.text ?? "",
      kind: token.kind,
      lemmas: [],
      isEntity: false,
      span: token.span,
    });
  }

  // Step 3: Disambiguate if we have bigram data
  if (bigrams && wordTokens.length > 0) {
    const disambiguator = new Disambiguator(lemmatizer, bigrams);

    for (let i = 0; i < wordTokens.length; i++) {
      const { index, token, sentenceStart } = wordTokens[i];
      const prevToken = i > 0 ? wordTokens[i - 1].token : null;
      const nextToken = i < wordTokens.length - 1 ? wordTokens[i + 1].token : null;

      const result = disambiguator.disambiguate(
        token.text ?? "",
        prevToken?.text ?? null,
        nextToken?.text ?? null,
        {
          prevLemmas: prevToken?.text ? getLemmas(prevToken.text) : undefined,
          nextLemmas: nextToken?.text ? getLemmas(nextToken.text) : undefined,
          sentenceStart,
        }
      );

      results[index].disambiguated = result.lemma;
      results[index].confidence = result.confidence;
    }
  } else {
    // No disambiguation - use first lemma
    for (const { index } of wordTokens) {
      const processed = results[index];
      if (processed.lemmas.length > 0) {
        processed.disambiguated = processed.lemmas[0];
        processed.confidence = processed.lemmas.length === 1 ? 1.0 : 0.5;
      }
    }
  }

  return results;
}

/**
 * A noun or verb whose lemma is spelled like a function word: "sumarið" is
 * the noun sumar (summer), not the pronoun sumar; "nam" is the verb nema, not
 * the conjunction. Only forms that are not stopwords themselves qualify.
 */
export function isContentHomograph(
  lemma: string,
  surface: string,
  lemmatizer: LemmatizerLike
): boolean {
  if (!STOPWORDS_IS.has(lemma) || isStopword(surface)) return false;
  const readings = lemmatizer.lemmatizeWithPOS?.(surface) ?? [];
  return readings.some(
    (r) => r.lemma === lemma && !r.isRare && (r.pos === "no" || r.pos === "so")
  );
}

/**
 * Extract unique indexable lemmas from text.
 *
 * @param text - Input text
 * @param lemmatizer - Lemmatizer instance
 * @param options - Processing options
 * @returns Set of unique lemmas suitable for search indexing
 */
export function extractIndexableLemmas(
  text: string,
  lemmatizer: LemmatizerLike,
  options: ProcessOptions = {}
): Set<string> {
  const {
    removeStopwords = false,
    indexAllCandidates = true,
    useContextualStopwords = false,
  } = options;

  const processed = processText(text, lemmatizer, options);
  const lemmas = new Set<string>();

  /**
   * Check if a lemma should be filtered as a stopword.
   * @param surface - The word as written, absent for compound parts
   */
  const shouldFilter = (lemma: string, surface?: string): boolean => {
    if (!removeStopwords) return false;
    if (surface && isContentHomograph(lemma, surface, lemmatizer)) return false;
    return useContextualStopwords ? isContextualStopword(lemma) : STOPWORDS_IS.has(lemma);
  };

  for (const token of processed) {
    // Skip entities
    if (token.isEntity) {
      continue;
    }

    // A token whose surface form is a stopword is never indexable — catches
    // lemmatization escapes (er → vera, sem → semja, á → eiga, hún → húnn,
    // var → vera). Contextual mode needs the lemma for POS-based filtering,
    // so it keeps its own path.
    if (removeStopwords && !useContextualStopwords && isStopword(token.original)) {
      continue;
    }

    if (indexAllCandidates) {
      // Index ALL candidate lemmas for better search recall
      for (const lemma of token.lemmas) {
        if (!shouldFilter(lemma, token.original)) {
          lemmas.add(lemma);
        }
      }
    } else {
      // Use disambiguated lemma if available (better precision)
      if (token.disambiguated) {
        if (!shouldFilter(token.disambiguated, token.original)) {
          lemmas.add(token.disambiguated);
        }
      }
    }

    // Also add compound parts if split
    if (token.compoundSplit?.isCompound) {
      const partLemmas = token.compoundLemmas ?? token.compoundSplit.parts;
      for (const lemma of partLemmas) {
          if (!shouldFilter(lemma)) {
            lemmas.add(lemma);
          }
        }
    }
  }

  return lemmas;
}

/**
 * Options for building a backend-agnostic boolean search query.
 */
export interface SearchQueryOptions extends ProcessOptions {
  /** Operator between token groups (AND). Default: " & " */
  andOperator?: string;
  /** Operator between candidate lemmas within a group (OR). Default: " | " */
  orOperator?: string;
  /** Wrap groups with multiple terms in parentheses. Default: true */
  wrapGroups?: boolean;
  /**
   * Include the original token (lowercased) in each group for recall.
   * Useful for unknown words or when you want a fallback.
   * Default: false
   */
  includeOriginal?: boolean;
  /** Lowercase original tokens when includeOriginal is true. Default: true */
  lowercaseOriginal?: boolean;
}

/**
 * Result for a backend-agnostic boolean search query.
 */
export interface SearchQueryResult {
  /** Lemma groups per token (OR within group, AND between groups) */
  groups: string[][];
  /** Boolean query string using provided operators */
  query: string;
}

/**
 * Build a backend-agnostic boolean query string from user input.
 *
 * Use the same lemmatization pipeline as indexing, then:
 * - OR within a token's candidate lemmas
 * - AND across tokens
 *
 * @param text - User search input
 * @param lemmatizer - Lemmatizer instance
 * @param options - Query + processing options
 */
export function buildSearchQuery(
  text: string,
  lemmatizer: LemmatizerLike,
  options: SearchQueryOptions = {}
): SearchQueryResult {
  const {
    removeStopwords = false,
    indexAllCandidates = true,
    useContextualStopwords = false,
    andOperator = " & ",
    orOperator = " | ",
    wrapGroups = true,
    includeOriginal = false,
    lowercaseOriginal = true,
  } = options;

  const processed = processText(text, lemmatizer, { names: "always", ...options });
  const groups: string[][] = [];

  /**
   * Check if a lemma should be filtered as a stopword.
   * @param surface - The word as written, absent for compound parts
   */
  const shouldFilter = (lemma: string, surface?: string): boolean => {
    if (!removeStopwords) return false;
    if (surface && isContentHomograph(lemma, surface, lemmatizer)) return false;
    return useContextualStopwords ? isContextualStopword(lemma) : STOPWORDS_IS.has(lemma);
  };

  for (const token of processed) {
    // Mirror indexing behavior: skip entities
    if (token.isEntity) continue;

    // Mirror indexing: surface-form stopwords are dropped entirely
    // (catches lemmatization escapes like er → vera, á → eiga).
    if (removeStopwords && !useContextualStopwords && isStopword(token.original)) {
      continue;
    }

    let candidates: string[] = [];
    if (indexAllCandidates) {
      candidates = token.lemmas;
    } else if (token.disambiguated) {
      candidates = [token.disambiguated];
    }

    if (includeOriginal) {
      const raw = token.original ?? "";
      if (raw.length > 0) {
        const original = lowercaseOriginal ? raw.toLowerCase() : raw;
        candidates = [...candidates, original];
      }
    }

    const unique = [
      ...new Set(candidates.filter((lemma) => lemma && !shouldFilter(lemma, token.original))),
    ];

    if (unique.length > 0) {
      groups.push(unique);
    }
  }

  const query = groups
    .map((group) => {
      const joined = group.join(orOperator);
      if (wrapGroups && group.length > 1) {
        return `(${joined})`;
      }
      return joined;
    })
    .filter((part) => part.length > 0)
    .join(andOperator);

  return { groups, query };
}

/**
 * Strategy for benchmark comparisons.
 */
export type ProcessingStrategy = "naive" | "tokenized" | "disambiguated" | "full";

/**
 * Metrics from processing a text.
 */
export interface ProcessingMetrics {
  /** Total word count */
  wordCount: number;
  /** Words successfully lemmatized (not returned as-is) */
  lemmatizedCount: number;
  /** Coverage: lemmatized / total */
  coverage: number;
  /** Words with multiple candidate lemmas */
  ambiguousCount: number;
  /** Ambiguity rate: ambiguous / total */
  ambiguityRate: number;
  /** Average disambiguation confidence */
  avgConfidence: number;
  /** Compounds detected and split */
  compoundsFound: number;
  /** Named entities skipped */
  entitiesSkipped: number;
  /** Unique lemmas extracted */
  uniqueLemmas: number;
  /** Processing time in milliseconds */
  timeMs: number;
}

/**
 * Run benchmark with a specific strategy and collect metrics.
 */
export function runBenchmark(
  text: string,
  lemmatizer: LemmatizerLike,
  strategy: ProcessingStrategy,
  resources: {
    bigrams?: BigramProvider;
    compoundSplitter?: CompoundSplitter;
  } = {}
): ProcessingMetrics {
  const start = performance.now();

  let processed: ProcessedToken[];
  let lemmas: Set<string>;

  switch (strategy) {
    case "naive": {
      // Simple whitespace split + lemmatize
      const tokens = text.split(/\s+/).filter((t) => t.length > 0);
      const naiveProcessed: ProcessedToken[] = [];

      for (const token of tokens) {
        const cleaned = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
        if (cleaned) {
          const tokenLemmas = lemmatizer.lemmatize(cleaned);
          naiveProcessed.push({
            original: cleaned,
            kind: "word",
            lemmas: tokenLemmas,
            isEntity: false,
            disambiguated: tokenLemmas[0],
            confidence: tokenLemmas.length === 1 ? 1.0 : 0.5,
          });
        }
      }
      processed = naiveProcessed;
      lemmas = new Set(naiveProcessed.map((p) => p.disambiguated!).filter(Boolean));
      break;
    }

    case "tokenized": {
      // tokenize-is + lemmatize word tokens
      processed = processText(text, lemmatizer);
      lemmas = new Set(
        processed
          .filter((p) => p.kind === "word" && p.lemmas.length > 0)
          .map((p) => p.lemmas[0])
      );
      break;
    }

    case "disambiguated": {
      // tokenized + bigram disambiguation
      processed = processText(text, lemmatizer, {
        bigrams: resources.bigrams,
      });
      lemmas = extractIndexableLemmas(text, lemmatizer, {
        bigrams: resources.bigrams,
      });
      break;
    }

    case "full": {
      // disambiguated + compounds
      processed = processText(text, lemmatizer, {
        bigrams: resources.bigrams,
        compoundSplitter: resources.compoundSplitter,
      });
      lemmas = extractIndexableLemmas(text, lemmatizer, {
        bigrams: resources.bigrams,
        compoundSplitter: resources.compoundSplitter,
      });
      break;
    }
  }

  const timeMs = performance.now() - start;

  // Calculate metrics
  const wordTokens = processed.filter((p) => p.kind === "word");
  const wordCount = wordTokens.length;

  const lemmatizedCount = wordTokens.filter((p) => {
    // Considered lemmatized if not returned as-is
    return (
      p.lemmas.length > 0 &&
      !(p.lemmas.length === 1 && p.lemmas[0] === p.original.toLowerCase())
    );
  }).length;

  const ambiguousCount = wordTokens.filter((p) => p.lemmas.length > 1).length;

  const confidences = wordTokens
    .filter((p) => p.confidence !== undefined)
    .map((p) => p.confidence!);
  const avgConfidence =
    confidences.length > 0
      ? confidences.reduce((a, b) => a + b, 0) / confidences.length
      : 0;

  const compoundsFound = wordTokens.filter((p) => p.compoundSplit?.isCompound).length;
  const entitiesSkipped = processed.filter((p) => p.isEntity).length;

  return {
    wordCount,
    lemmatizedCount,
    coverage: wordCount > 0 ? lemmatizedCount / wordCount : 0,
    ambiguousCount,
    ambiguityRate: wordCount > 0 ? ambiguousCount / wordCount : 0,
    avgConfidence,
    compoundsFound,
    entitiesSkipped,
    uniqueLemmas: lemmas.size,
    timeMs,
  };
}

/**
 * A text segment, either plain or highlighted.
 */
export interface TextSegment {
  text: string;
  highlight: boolean;
}

/** Re-export TokenSpan for consumers */
export type { TokenSpan } from "tokenize-is";

/**
 * Result of highlighting a document.
 */
export interface HighlightResult {
  /** All segments in order */
  segments: TextSegment[];
  /** Number of matches found */
  matchCount: number;
}

/**
 * Options for highlighting.
 */
export interface HighlightOptions extends ProcessOptions {
  /**
   * Merge adjacent highlighted segments.
   * Default: true
   */
  mergeAdjacent?: boolean;
}

/**
 * Find and highlight query matches in a document.
 *
 * @param query - Search query text
 * @param document - Document to highlight
 * @param lemmatizer - Lemmatizer instance
 * @param options - Processing options
 * @returns Segments with highlight flags and match count
 *
 * @example
 * ```ts
 * const result = highlight("hestur", "Hestarnir eru á beitinni.", lemmatizer);
 * // result.segments = [
 * //   { text: "", highlight: false },
 * //   { text: "Hestarnir", highlight: true },
 * //   { text: " eru á beitinni.", highlight: false }
 * // ]
 * // result.matchCount = 1
 * ```
 */
export function highlight(
  query: string,
  document: string,
  lemmatizer: LemmatizerLike,
  options: HighlightOptions = {}
): HighlightResult {
  const { mergeAdjacent = true, ...processOptions } = options;

  // Extract query lemmas
  const queryLemmas = extractIndexableLemmas(query, lemmatizer, { names: "always", ...processOptions });
  if (queryLemmas.size === 0) {
    return { segments: [{ text: document, highlight: false }], matchCount: 0 };
  }

  // Process document with offsets
  const tokens = processText(document, lemmatizer, { ...processOptions, includeOffsets: true });

  // Find matching tokens
  const matches: Array<{ start: number; end: number }> = [];
  for (const token of tokens) {
    if (!token.span || token.isEntity) continue;

    // Check if any of the token's lemmas match the query
    const hasMatch = token.lemmas.some((lemma) => queryLemmas.has(lemma));
    if (hasMatch) {
      matches.push({ start: token.span.start, end: token.span.end });
    }
  }

  if (matches.length === 0) {
    return { segments: [{ text: document, highlight: false }], matchCount: 0 };
  }

  // Sort by start position and merge overlapping spans
  matches.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const match of matches) {
    const last = merged[merged.length - 1];
    if (last && match.start <= last.end) {
      // Overlapping or adjacent - extend
      last.end = Math.max(last.end, match.end);
    } else {
      merged.push({ ...match });
    }
  }

  // Build segments
  const segments: TextSegment[] = [];
  let cursor = 0;

  for (const span of merged) {
    // Add non-highlighted segment before this match
    if (span.start > cursor) {
      segments.push({ text: document.slice(cursor, span.start), highlight: false });
    }
    // Add highlighted segment
    segments.push({ text: document.slice(span.start, span.end), highlight: true });
    cursor = span.end;
  }

  // Add remaining non-highlighted text
  if (cursor < document.length) {
    segments.push({ text: document.slice(cursor), highlight: false });
  }

  // Optionally merge adjacent segments of same type
  if (mergeAdjacent && segments.length > 1) {
    const result: TextSegment[] = [segments[0]];
    for (let i = 1; i < segments.length; i++) {
      const prev = result[result.length - 1];
      const curr = segments[i];
      if (prev.highlight === curr.highlight) {
        prev.text += curr.text;
      } else {
        result.push(curr);
      }
    }
    return { segments: result, matchCount: merged.length };
  }

  return { segments, matchCount: merged.length };
}

/**
 * A snippet extracted from a document with highlighted matches.
 */
export interface Snippet {
  /** The snippet text (use segments for structured rendering) */
  text: string;
  /** Structured segments for custom rendering */
  segments: TextSegment[];
  /** Match density score (higher = more relevant) */
  score: number;
  /** Character offset where snippet starts in original document */
  start: number;
  /** Character offset where snippet ends in original document */
  end: number;
}

/**
 * Options for snippet extraction.
 */
export interface SnippetOptions extends ProcessOptions {
  /** Target words per snippet (default: 15) */
  snippetWords?: number;
  /** Maximum snippets to return (default: 3) */
  maxSnippets?: number;
  /** Truncation marker (default: "…") */
  ellipsis?: string;
  /** Try to break on sentence boundaries (default: true) */
  respectSentences?: boolean;
}

/**
 * Result of snippet extraction.
 */
export interface SnippetResult {
  /** Extracted snippets, sorted by relevance */
  snippets: Snippet[];
  /** Total matches in document */
  totalMatches: number;
}

/**
 * Extract the best matching snippets from a document.
 *
 * @param query - Search query text
 * @param document - Document to extract snippets from
 * @param lemmatizer - Lemmatizer instance
 * @param options - Snippet options
 * @returns Best matching snippets with highlight info
 *
 * @example
 * ```ts
 * const result = extractSnippets(
 *   "hestur",
 *   "Langt áður fyrr bjó maður á bæ. Hestarnir voru margir og góðir. Þeir gengu á fjöllum.",
 *   lemmatizer
 * );
 * // result.snippets[0].text = "…Hestarnir voru margir og góðir.…"
 * // result.snippets[0].segments = [
 * //   { text: "…", highlight: false },
 * //   { text: "Hestarnir", highlight: true },
 * //   { text: " voru margir og góðir.…", highlight: false }
 * // ]
 * ```
 */
export function extractSnippets(
  query: string,
  document: string,
  lemmatizer: LemmatizerLike,
  options: SnippetOptions = {}
): SnippetResult {
  const {
    snippetWords = 15,
    maxSnippets = 3,
    ellipsis = "…",
    respectSentences = true,
    ...processOptions
  } = options;

  // Extract query lemmas
  const queryLemmas = extractIndexableLemmas(query, lemmatizer, { names: "always", ...processOptions });
  if (queryLemmas.size === 0) {
    return { snippets: [], totalMatches: 0 };
  }

  // Process document with offsets
  const tokens = processText(document, lemmatizer, { ...processOptions, includeOffsets: true });

  // Find matching tokens with their spans
  const matches: Array<{ start: number; end: number; lemmas: string[] }> = [];
  for (const token of tokens) {
    if (!token.span || token.isEntity) continue;
    const matchingLemmas = token.lemmas.filter((lemma) => queryLemmas.has(lemma));
    if (matchingLemmas.length > 0) {
      matches.push({ start: token.span.start, end: token.span.end, lemmas: matchingLemmas });
    }
  }

  if (matches.length === 0) {
    return { snippets: [], totalMatches: 0 };
  }

  // Build word boundaries for snippet windowing
  const wordBoundaries: Array<{ start: number; end: number }> = [];
  for (const token of tokens) {
    if (token.span && token.kind === "word") {
      wordBoundaries.push({ start: token.span.start, end: token.span.end });
    }
  }

  // Find sentence boundaries if requested
  const sentenceBoundaries: number[] = [0];
  if (respectSentences) {
    const sentenceEnders = /[.!?]+[\s\n]+/g;
    let match: RegExpExecArray | null;
    while ((match = sentenceEnders.exec(document)) !== null) {
      sentenceBoundaries.push(match.index + match[0].length);
    }
    sentenceBoundaries.push(document.length);
  }

  // Score windows around each match
  interface Window {
    start: number;
    end: number;
    matchCount: number;
    uniqueLemmas: Set<string>;
    score: number;
  }

  const windows: Window[] = [];
  const halfWindow = Math.floor(snippetWords / 2);

  for (let i = 0; i < matches.length; i++) {
    const centerMatch = matches[i];

    // Find word index of this match
    const centerWordIdx = wordBoundaries.findIndex(
      (wb) => wb.start <= centerMatch.start && wb.end >= centerMatch.end
    );
    if (centerWordIdx === -1) continue;

    // Determine word window
    const startWordIdx = Math.max(0, centerWordIdx - halfWindow);
    const endWordIdx = Math.min(wordBoundaries.length - 1, centerWordIdx + halfWindow);

    let windowStart = wordBoundaries[startWordIdx].start;
    let windowEnd = wordBoundaries[endWordIdx].end;

    // Snap to sentence boundaries if possible
    if (respectSentences) {
      for (let j = sentenceBoundaries.length - 1; j >= 0; j--) {
        if (sentenceBoundaries[j] <= windowStart) {
          const sentenceStart = sentenceBoundaries[j];
          // Only snap if it doesn't make the window too long
          if (windowEnd - sentenceStart < snippetWords * 10) {
            windowStart = sentenceStart;
          }
          break;
        }
      }
      for (let j = 0; j < sentenceBoundaries.length; j++) {
        if (sentenceBoundaries[j] >= windowEnd) {
          const sentenceEnd = sentenceBoundaries[j];
          if (sentenceEnd - windowStart < snippetWords * 10) {
            windowEnd = sentenceEnd;
          }
          break;
        }
      }
    }

    // Count matches and unique lemmas in this window
    const uniqueLemmas = new Set<string>();
    let matchCount = 0;
    for (const m of matches) {
      if (m.start >= windowStart && m.end <= windowEnd) {
        matchCount++;
        for (const lemma of m.lemmas) {
          uniqueLemmas.add(lemma);
        }
      }
    }

    // Score: prioritize unique lemma coverage, then density
    const score = uniqueLemmas.size * 10 + matchCount;

    windows.push({ start: windowStart, end: windowEnd, matchCount, uniqueLemmas, score });
  }

  // Sort by score descending
  windows.sort((a, b) => b.score - a.score);

  // Select non-overlapping windows
  const selectedWindows: Window[] = [];
  for (const win of windows) {
    if (selectedWindows.length >= maxSnippets) break;
    // Check for overlap with already selected windows
    const overlaps = selectedWindows.some(
      (sw) => !(win.end <= sw.start || win.start >= sw.end)
    );
    if (!overlaps) {
      selectedWindows.push(win);
    }
  }

  // Sort selected windows by document position
  selectedWindows.sort((a, b) => a.start - b.start);

  // Build snippets
  const snippets: Snippet[] = [];

  for (const win of selectedWindows) {
    const snippetText = document.slice(win.start, win.end).trim();

    // Build segments for this snippet
    const snippetMatches = matches.filter((m) => m.start >= win.start && m.end <= win.end);
    const segments: TextSegment[] = [];
    let cursor = win.start;

    // Add leading ellipsis if not at document start
    const needsLeadingEllipsis = win.start > 0;
    const needsTrailingEllipsis = win.end < document.length;

    if (needsLeadingEllipsis) {
      segments.push({ text: ellipsis, highlight: false });
    }

    for (const m of snippetMatches) {
      if (m.start > cursor) {
        segments.push({ text: document.slice(cursor, m.start), highlight: false });
      }
      segments.push({ text: document.slice(m.start, m.end), highlight: true });
      cursor = m.end;
    }

    if (cursor < win.end) {
      segments.push({ text: document.slice(cursor, win.end), highlight: false });
    }

    if (needsTrailingEllipsis) {
      // Append ellipsis to last segment if not highlighted, else add new segment
      const last = segments[segments.length - 1];
      if (last && !last.highlight) {
        last.text = last.text.trimEnd() + ellipsis;
      } else {
        segments.push({ text: ellipsis, highlight: false });
      }
    }

    // Trim whitespace from first non-ellipsis segment
    if (segments.length > 0) {
      const firstIdx = needsLeadingEllipsis ? 1 : 0;
      if (segments[firstIdx]) {
        segments[firstIdx].text = segments[firstIdx].text.trimStart();
      }
    }

    // Build text representation
    const text = segments.map((s) => s.text).join("");

    snippets.push({
      text,
      segments,
      score: win.score,
      start: win.start,
      end: win.end,
    });
  }

  return { snippets, totalMatches: matches.length };
}
