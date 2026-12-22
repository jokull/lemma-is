/**
 * Binary format lemmatizer for efficient memory usage.
 *
 * Uses ArrayBuffer with TypedArray views and binary search for O(log n) lookups.
 * Target memory: ~70MB vs ~1.2GB for JS Map-based approach.
 *
 * Binary file format:
 * - Header (32 bytes): magic, version, counts
 * - String pool: all strings concatenated UTF-8
 * - Lemma index: offsets + lengths
 * - Word index: offsets + lengths (sorted alphabetically)
 * - Entry offsets: start/end of entries for each word
 * - Entries: packed lemmaIdx:20 + posCode:4
 * - Bigrams: word1/word2 offsets + lengths + frequencies (sorted)
 */

import type {
  WordClass,
  LemmaWithPOS,
  LemmaWithMorph,
  LemmatizerLike,
  LemmatizeOptions,
  BigramProvider,
  GrammaticalCase,
  GrammaticalGender,
  GrammaticalNumber,
  MorphFeatures,
} from "./types.js";

const MAGIC = 0x4c454d41; // "LEMA"

// A token is a "word" for lemmatization purposes if it contains at least one
// Icelandic letter. Pure whitespace/punctuation is never a lemma.
const HAS_LETTER = /[a-záéíóúýþæöð]/i;
const HAS_DIGIT = /[0-9]/;

/**
 * Common Icelandic inflectional endings, longest first, used to recover the
 * stem of an unknown inflected form (e.g. "skógs" → "skóg" → skógur,
 * "kýrnanna" → "kýr" → kýr, "óxum" → "óx" → vaxa). Only real dictionary
 * lemmas are ever returned from a stripped form.
 */
const UNKNOWN_FORM_SUFFIXES = [
  // definite + case (longest first)
  "arinnar", // fem gen sg def
  "arins", // masc gen sg def
  "innar", // fem gen sg def
  "inum", // masc/neut dat sg def
  "unum", // dat pl def
  "nanna", // gen pl def (kýrnanna → kýr, mannanna → maður)
  "anna", // gen pl def
  "nna", // gen pl def (kúnna → kýr)
  "inni", // fem dat sg def
  "unni", // fem dat sg def (pizzunni → pizzu)
  "nni", // dat sg def (konunni → konu)
  "inu", // neut dat sg def
  "sins", // masc gen sg def (vinsins → vin)
  "ins", // masc/neut gen sg def
  "una", // fem acc sg def
  "ið", // neut nom/acc sg def
  "inn", // masc nom sg def (brandinn → brand)
  "in", // fem nom sg def
  // case / number endings
  "um", // dat pl / verb past 1pl (óxum → óx)
  "ir", // masc nom pl (brandir → brand)
  "nar", // nom/acc pl def (lýsnar → lýs)
  "ar", // fem nom pl / masc gen sg
  "ur", // masc nom sg
  "ra", // gen pl (adj) (hvorugra → hvorug)
  "ri", // dat sg (adj) (fyrstri → fyrst)
  "ði", // weak verb past
  "ðum", // verb past 1pl
  "ðu", // verb past 3pl
  "u", // dat sg / verb past 3pl (óxu → óx)
  "i", // dat sg
  "a", // gen pl / fem acc sg
  "s", // gen sg (skógs → skóg)
  "ð",
  "n",
  "t",
];

/** Shortest unknown word resolved as a compound of an unlisted head + known tail. */
const MIN_COMPOUND_LENGTH = 6;
const MIN_COMPOUND_HEAD = 2;
const MIN_COMPOUND_TAIL = 3;
/** An unrecognised head (bófa-, facebook-) needs at least this much known tail. */
const MIN_TAIL_FOR_UNKNOWN_HEAD = 5;
/** Every constituent has a vowel; "br" + "andir" is not a compound. */
const VOWEL = /[aeiouyáéíóúýæö]/;
/** Tail homographs this many times rarer than the best reading are dropped. */
const TAIL_RANK_RATIO = 10;
/**
 * Inflectional endings that are also dictionary words (arnir → örn). As the
 * tail of an unknown word they are the ending, not a constituent.
 */
export const ENDINGS_NOT_TAILS = new Set([
  "ana", "ann", "anna", "anni", "ans", "arinn", "arnar", "arni", "arnir", "arins",
  "aði", "aðir", "aðar", "aður", "aðri", "asta", "asti", "astur", "andi", "andinn",
  "inn", "inna", "innar", "inni", "ins", "inu", "inum", "irnar", "irnir", "ist",
  "nar", "nir", "num", "unnar", "unni", "unum", "urinn", "urnar", "ust", "uðu",
  "uðum", "uðust", "aðist", "ari", "arar", "ara", "una", "unar", "ing", "inga",
]);
/** Any form of the adjective suffix -legur; heads no noun (not lega, legur). */
const LEGUR_TAIL = /leg(?!g)\p{L}*$/u;
/** A frequent -legur adjective, used to check that a -leg… tail is a form of it. */
const LEGUR_MODEL = "nauðsyn";

/** Unknown forms shorter than this are never stem-stripped. */
const MIN_FALLBACK_WORD_LENGTH = 3;
/** Stripped stems shorter than this are rejected. */
const MIN_FALLBACK_STEM_LENGTH = 2;

// POS code to string mapping (must match build-binary.py)
const CODE_TO_POS: WordClass[] = [
  "no",
  "so",
  "lo",
  "ao",
  "fs",
  "fn",
  "st",
  "to",
  "gr",
  "uh",
];

// Case code to string mapping (must match build-binary.py)
// 0=none, 1=nf, 2=þf, 3=þgf, 4=ef
const CODE_TO_CASE: (GrammaticalCase | undefined)[] = [
  undefined, // 0 = none
  "nf", // 1 = nominative
  "þf", // 2 = accusative
  "þgf", // 3 = dative
  "ef", // 4 = genitive
];

// Gender code to string mapping (must match build-binary.py)
// 0=none, 1=kk, 2=kvk, 3=hk
const CODE_TO_GENDER: (GrammaticalGender | undefined)[] = [
  undefined, // 0 = none
  "kk", // 1 = masculine
  "kvk", // 2 = feminine
  "hk", // 3 = neuter
];

// Number code to string mapping (must match build-binary.py)
// 0=et/none, 1=ft
const CODE_TO_NUMBER: (GrammaticalNumber | undefined)[] = [
  "et", // 0 = singular (or none)
  "ft", // 1 = plural
];

export interface BinaryLemmatizerOptions {
  fetch?: typeof fetch;
}

export interface BinaryLemmatizeOptions extends LemmatizeOptions {
  wordClass?: WordClass;
}

export class BinaryLemmatizer implements LemmatizerLike, BigramProvider {
  private byteLength: number;
  private stringPool: Uint8Array;
  private lemmaOffsets: Uint32Array;
  private lemmaLengths: Uint8Array;
  private wordOffsets: Uint32Array;
  private wordLengths: Uint8Array;
  private entryOffsets: Uint32Array;
  private entries: Uint32Array;
  private bigramW1Offsets: Uint32Array;
  private bigramW1Lengths: Uint8Array;
  private bigramW2Offsets: Uint32Array;
  private bigramW2Lengths: Uint8Array;
  private bigramFreqs: Uint32Array;

  private lemmaCount: number;
  private wordCount: number;
  private entryCount: number;
  private bigramCount: number;
  private version: number;

  private decoder = new TextDecoder("utf-8");
  private encoder = new TextEncoder();
  /** Scratch space for the UTF-8 bytes of the word being looked up. */
  private scratch = new Uint8Array(256);

  private constructor(buffer: ArrayBuffer, byteOffset = 0) {
    const view = new DataView(buffer, byteOffset);

    // Read header
    const magic = view.getUint32(0, true);
    if (magic !== MAGIC) {
      throw new Error(
        `Invalid binary format: expected magic 0x${MAGIC.toString(16)}, got 0x${magic.toString(16)}`
      );
    }

    this.version = view.getUint32(4, true);
    if (this.version < 1 || this.version > 4) {
      throw new Error(`Unsupported version: ${this.version}`);
    }

    const stringPoolSize = view.getUint32(8, true);
    this.lemmaCount = view.getUint32(12, true);
    this.wordCount = view.getUint32(16, true);
    this.entryCount = view.getUint32(20, true);
    this.bigramCount = view.getUint32(24, true);
    // reserved at 28

    // Calculate section offsets
    let offset = byteOffset + 32;

    // String pool
    this.stringPool = new Uint8Array(buffer, offset, stringPoolSize);
    offset += stringPoolSize;

    // Lemma offsets (u32 × lemmaCount)
    this.lemmaOffsets = new Uint32Array(buffer, offset, this.lemmaCount);
    offset += this.lemmaCount * 4;

    // Lemma lengths (u8 × lemmaCount)
    this.lemmaLengths = new Uint8Array(buffer, offset, this.lemmaCount);
    offset += this.lemmaCount;
    // Align to 4 bytes
    offset = (offset + 3) & ~3;

    // Word offsets (u32 × wordCount)
    this.wordOffsets = new Uint32Array(buffer, offset, this.wordCount);
    offset += this.wordCount * 4;

    // Word lengths (u8 × wordCount)
    this.wordLengths = new Uint8Array(buffer, offset, this.wordCount);
    offset += this.wordCount;
    // Align to 4 bytes
    offset = (offset + 3) & ~3;

    // Entry offsets (u32 × (wordCount + 1))
    this.entryOffsets = new Uint32Array(buffer, offset, this.wordCount + 1);
    offset += (this.wordCount + 1) * 4;

    // Entries (u32 × entryCount)
    this.entries = new Uint32Array(buffer, offset, this.entryCount);
    offset += this.entryCount * 4;

    // Bigram word1 offsets
    this.bigramW1Offsets = new Uint32Array(buffer, offset, this.bigramCount);
    offset += this.bigramCount * 4;

    // Bigram word1 lengths
    this.bigramW1Lengths = new Uint8Array(buffer, offset, this.bigramCount);
    offset += this.bigramCount;
    // Align to 4 bytes
    offset = (offset + 3) & ~3;

    // Bigram word2 offsets
    this.bigramW2Offsets = new Uint32Array(buffer, offset, this.bigramCount);
    offset += this.bigramCount * 4;

    // Bigram word2 lengths
    this.bigramW2Lengths = new Uint8Array(buffer, offset, this.bigramCount);
    offset += this.bigramCount;
    // Align to 4 bytes
    offset = (offset + 3) & ~3;

    // Bigram frequencies
    this.bigramFreqs = new Uint32Array(buffer, offset, this.bigramCount);
    this.byteLength = offset + this.bigramCount * 4 - byteOffset;
  }

  /**
   * Load binary lemmatizer from URL.
   */
  static async load(
    url: string,
    options: BinaryLemmatizerOptions = {}
  ): Promise<BinaryLemmatizer> {
    const fetchFn = options.fetch ?? fetch;
    const response = await fetchFn(url);

    if (!response.ok) {
      throw new Error(`Failed to load binary data: ${response.status}`);
    }

    const buffer = await response.arrayBuffer();
    return new BinaryLemmatizer(buffer);
  }

  /**
   * Load from bytes already in memory. Pass the `readFileSync` result as is:
   * the model reads from it in place, so memory stays at the file size.
   * (`buffer.buffer.slice(...)` copies and doubles it.)
   */
  static loadFromBuffer(data: ArrayBufferLike | Uint8Array): BinaryLemmatizer {
    if (!(data instanceof Uint8Array)) {
      return new BinaryLemmatizer(data as ArrayBuffer);
    }
    // The typed-array views need 4-byte alignment. readFileSync gives large
    // files their own aligned buffer, so this only copies for pooled buffers.
    const view = data.byteOffset % 4 === 0 ? data : new Uint8Array(data);
    return new BinaryLemmatizer(view.buffer as ArrayBuffer, view.byteOffset);
  }

  /**
   * Get string from string pool.
   */
  private getString(offset: number, length: number): string {
    return this.decoder.decode(this.stringPool.subarray(offset, offset + length));
  }

  /**
   * Get lemma by index.
   */
  private getLemma(index: number): string {
    return this.getString(this.lemmaOffsets[index], this.lemmaLengths[index]);
  }

  /**
   * Get word by index.
   */
  private getWord(index: number): string {
    return this.getString(this.wordOffsets[index], this.wordLengths[index]);
  }

  /**
   * Binary search for word in sorted word array. Compares UTF-8 bytes in
   * place (the array is sorted by code point, which is UTF-8 byte order), so
   * a lookup allocates no strings.
   * Returns index or -1 if not found.
   */
  private findWord(word: string): number {
    // Word lengths are stored in a u8, so nothing longer can be in the model.
    const { read, written } = this.encoder.encodeInto(word, this.scratch);
    if (read < word.length) return -1;

    const { scratch, stringPool, wordOffsets, wordLengths } = this;
    let left = 0;
    let right = this.wordCount - 1;

    while (left <= right) {
      const mid = (left + right) >>> 1;
      const offset = wordOffsets[mid];
      const length = wordLengths[mid];
      const shared = length < written ? length : written;

      let i = 0;
      while (i < shared && stringPool[offset + i] === scratch[i]) i++;
      const order =
        i < shared ? stringPool[offset + i] - scratch[i] : length - written;

      if (order === 0) return mid;
      if (order < 0) {
        left = mid + 1;
      } else {
        right = mid - 1;
      }
    }

    return -1;
  }

  /**
   * Look up possible lemmas for a word form.
   * Results are sorted by corpus frequency (most common first).
   * Duplicates are removed (same lemma with different morph features).
   */
  lemmatize(word: string, options: BinaryLemmatizeOptions = {}): string[] {
    const normalized = word.toLowerCase();

    // Non-word tokens (whitespace, punctuation) are never lemmas.
    // Digit-containing tokens pass through (numbers/dates are filtered
    // upstream by the caller's includeNumbers handling).
    if (!HAS_LETTER.test(normalized)) {
      return HAS_DIGIT.test(normalized) ? [normalized] : [];
    }

    const idx = this.findWord(normalized);

    if (idx === -1) {
      // Unknown form. A compound inflects like its last constituent, so the
      // known tail gives the headword (froskmennirnir → froskmaður).
      const compound = this.resolveCompound(normalized);
      if (compound) return compound;
      // Otherwise strip common inflectional endings to recover the stem's
      // lemmas (skógs → skógur, kýrnanna → kýr, óxum → vaxa). Never returns
      // the stripped string itself as a lemma.
      return this.stemFallback(normalized);
    }

    const start = this.entryOffsets[idx];
    const end = this.entryOffsets[idx + 1];

    const { wordClass } = options;
    // Names that share a form with a common word (Einar / einar) are only
    // plausible readings of a lowercase token when the caller says so.
    const skipNames = options.names === "capitalized" && word === normalized;
    const skipRare = options.rareReadings === false;
    const seen = new Set<string>();
    const result: string[] = [];

    for (let i = start; i < end; i++) {
      const { lemmaIdx, posCode, isName, isRare } = this.unpackEntry(this.entries[i]);
      const pos = CODE_TO_POS[posCode];

      if (
        (wordClass && pos !== wordClass) ||
        (isName && skipNames) ||
        (isRare && skipRare)
      ) {
        continue;
      }

      const lemma = this.getLemma(lemmaIdx);
      if (!seen.has(lemma)) {
        seen.add(lemma);
        result.push(lemma);
      }
    }

    if (result.length === 0) {
      // Only names or rare readings: better those than nothing.
      return skipRare || skipNames
        ? this.lemmatize(word, { wordClass })
        : [normalized];
    }

    return result;
  }

  /**
   * Resolve an unlisted compound through its longest known tail: a compound
   * takes the inflection of its last constituent, so the lemma is the head as
   * written plus the tail's lemma. Returns null when no split is plausible.
   */
  resolveCompound(word: string): string[] | null {
    const readings = this.compoundReadings(word);
    return readings && [...new Set(readings.map((r) => r.lemma))];
  }

  /** Readings of an unlisted compound, inflected like its tail. */
  private compoundReadings(word: string, strict = false): LemmaWithMorph[] | null {
    if (word.length < MIN_COMPOUND_LENGTH || word.includes(" ")) return null;

    const withHead = (length: number, readings: LemmaWithMorph[]) =>
      readings.map((r) => ({
        ...r,
        lemma: word.slice(0, length) + r.lemma,
        rank: this.lemmaCount, // unlisted, so rarer than every listed lemma
      }));

    const legur = LEGUR_TAIL.exec(word);
    if (legur && !strict && legur.index >= MIN_COMPOUND_HEAD) {
      const model = this.listedReadings(LEGUR_MODEL + legur[0]).filter(
        (r) => r.pos === "lo"
      );
      if (model.length > 0) {
        return withHead(legur.index, model.map((r) => ({ ...r, lemma: "legur" })));
      }
    }

    // A hyphen marks the boundary: Suður-Afríkumenn → suður-afríkumaður.
    const hyphen = word.lastIndexOf("-");
    if (hyphen !== -1) {
      const tail = strict ? null : this.compoundTail(word, hyphen + 1);
      return tail && withHead(hyphen + 1, tail.readings);
    }

    for (let i = MIN_COMPOUND_HEAD; i <= word.length - MIN_COMPOUND_TAIL; i++) {
      const tail = this.compoundTail(word, i, strict);
      if (!tail) continue;
      // A linking -s- belongs to the head: tvívetnis+kort, not tvívetni+skort.
      const afterS = word[i] === "s" ? this.compoundTail(word, i + 1) : null;
      return afterS && afterS.rank < tail.rank
        ? withHead(i + 1, afterS.readings)
        : withHead(i, tail.readings);
    }
    return null;
  }

  /** A dictionary word, or dictionary words back to back (lögreglu+stjóra). */
  private isBuiltFromWords(text: string): boolean {
    if (this.findWord(text) !== -1) return true;
    for (let i = MIN_COMPOUND_TAIL; i < text.length - MIN_COMPOUND_TAIL; i++) {
      if (this.findWord(text.slice(i)) !== -1 && this.isBuiltFromWords(text.slice(0, i))) {
        return true;
      }
    }
    return false;
  }

  /** Readings of `word` from position `i` on, if that can head a compound. */
  private compoundTail(
    word: string,
    i: number,
    strict = false
  ): { readings: LemmaWithMorph[]; rank: number } | null {
    const tail = word.slice(i);
    const head = word.slice(0, i);
    if (!VOWEL.test(head)) return null;
    if (strict && (head.length < MIN_COMPOUND_TAIL || tail.length <= MIN_COMPOUND_TAIL)) {
      return null;
    }
    if (tail.length < MIN_COMPOUND_TAIL || ENDINGS_NOT_TAILS.has(tail)) return null;
    const idx = this.findWord(tail);
    if (idx === -1) return null;
    if (
      (strict || (tail.length < MIN_TAIL_FOR_UNKNOWN_HEAD && !head.endsWith("-"))) &&
      !this.isBuiltFromWords(head)
    ) {
      return null;
    }

    const ordinary = this.readingsAt(idx).filter((r) => !r.isName && !r.isRare);
    // Compounds are overwhelmingly nominal; verbs only when nothing else fits.
    const nominal = ordinary.filter((r) => r.pos === "no" || r.pos === "lo");
    const pool =
      nominal.length > 0 || strict ? nominal : ordinary.filter((r) => r.pos === "so");
    if (pool.length === 0) return null;
    const rank = Math.min(...pool.map((r) => r.rank!));
    const limit = (rank + 1) * TAIL_RANK_RATIO;
    return { readings: pool.filter((r) => r.rank! + 1 <= limit), rank };
  }

  /**
   * Recover lemmas for an unknown inflected form by stripping inflectional
   * endings (see UNKNOWN_FORM_SUFFIXES). Only lemmas of real dictionary
   * forms are returned; the stripped string itself is never a candidate.
   */
  private stemFallback(word: string): string[] {
    if (word.length < MIN_FALLBACK_WORD_LENGTH) {
      return [word];
    }
    for (const suffix of UNKNOWN_FORM_SUFFIXES) {
      if (!word.endsWith(suffix)) {
        continue;
      }
      const stem = word.slice(0, word.length - suffix.length);
      if (stem.length < MIN_FALLBACK_STEM_LENGTH) {
        continue;
      }
      const stemIdx = this.findWord(stem);
      if (stemIdx === -1) {
        continue;
      }
      const stemStart = this.entryOffsets[stemIdx];
      const stemEnd = this.entryOffsets[stemIdx + 1];
      const seen = new Set<string>();
      const lemmas: string[] = [];
      for (let j = stemStart; j < stemEnd; j++) {
        const { lemmaIdx } = this.unpackEntry(this.entries[j]);
        const lemma = this.getLemma(lemmaIdx);
        if (!seen.has(lemma)) {
          seen.add(lemma);
          lemmas.push(lemma);
        }
      }
      // Skip empty results and self-identity (word is its own lemma).
      if (lemmas.length === 0 || (lemmas.length === 1 && lemmas[0] === word)) {
        continue;
      }
      return lemmas;
    }
    return [word];
  }

  /**
   * Unpack entry based on binary format version.
   * Odd versions (compact): bits 0-3=pos, bits 4-23=lemmaIdx
   * Even versions (morph): bits 0-3=pos, bits 4-6=case, bits 7-8=gender, bit 9=number, bits 10-29=lemmaIdx
   * Versions 3 and 4 add bit 30, a reading indexing should skip, and bit 31,
   * a reading that exists only as a proper noun.
   */
  private unpackEntry(entry: number): {
    lemmaIdx: number;
    posCode: number;
    caseCode: number;
    genderCode: number;
    numberCode: number;
    isName: boolean;
    isRare: boolean;
  } {
    const isName = this.version >= 3 && entry >>> 31 === 1;
    const isRare = this.version >= 3 && ((entry >>> 30) & 1) === 1;
    if (!this.hasMorphFeatures()) {
      return {
        lemmaIdx: (entry >>> 4) & 0xfffff,
        posCode: entry & 0xf,
        caseCode: 0,
        genderCode: 0,
        numberCode: 0,
        isName,
        isRare,
      };
    }
    return {
      lemmaIdx: (entry >>> 10) & 0xfffff,
      posCode: entry & 0xf,
      caseCode: (entry >>> 4) & 0x7,
      genderCode: (entry >>> 7) & 0x3,
      numberCode: (entry >>> 9) & 0x1,
      isName,
      isRare,
    };
  }

  /**
   * Look up lemmas with their word class (POS) tags.
   * Duplicates are removed (same lemma+pos with different morph features).
   * Unlisted compounds are resolved through their last constituent.
   */
  lemmatizeWithPOS(word: string): LemmaWithPOS[] {
    const seen = new Set<string>();
    const result: LemmaWithPOS[] = [];
    for (const { morph: _, ...reading } of this.lemmatizeWithMorph(word)) {
      const key = `${reading.lemma}:${reading.pos}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(reading);
    }
    return result;
  }

  /**
   * Look up lemmas with word class and morphological features.
   * Features are only present when the binary was built with them.
   * Unlisted compounds are resolved through their last constituent.
   */
  lemmatizeWithMorph(word: string): LemmaWithMorph[] {
    const normalized = word.toLowerCase();
    const listed = this.listedReadings(normalized);
    return listed.length > 0 ? listed : this.compoundReadings(normalized) ?? [];
  }

  private listedReadings(normalized: string): LemmaWithMorph[] {
    const idx = this.findWord(normalized);
    return idx === -1 ? [] : this.readingsAt(idx);
  }

  private readingsAt(idx: number): LemmaWithMorph[] {
    const result: LemmaWithMorph[] = [];
    for (let i = this.entryOffsets[idx]; i < this.entryOffsets[idx + 1]; i++) {
      const { lemmaIdx, posCode, caseCode, genderCode, numberCode, isName, isRare } =
        this.unpackEntry(this.entries[i]);

      const morph: MorphFeatures = {};
      const caseVal = CODE_TO_CASE[caseCode];
      const genderVal = CODE_TO_GENDER[genderCode];
      const numberVal = CODE_TO_NUMBER[numberCode];

      if (caseVal) morph.case = caseVal;
      if (genderVal) morph.gender = genderVal;
      if (numberVal) morph.number = numberVal;

      result.push({
        lemma: this.getLemma(lemmaIdx),
        pos: CODE_TO_POS[posCode] ?? ("" as WordClass),
        // The lemma table is sorted by corpus frequency at build time, so the
        // lemma index doubles as a frequency rank.
        rank: lemmaIdx,
        morph: this.hasMorphFeatures() && Object.keys(morph).length > 0 ? morph : undefined,
        ...(isName && { isName }),
        ...(isRare && { isRare }),
      });
    }
    return result;
  }

  /**
   * Check if morphological features are available (version 2+).
   */
  hasMorphFeatures(): boolean {
    return this.version % 2 === 0;
  }

  /**
   * Get the binary format version.
   */
  getVersion(): number {
    return this.version;
  }

  /**
   * Binary search for bigram. Returns index or -1.
   */
  private findBigram(word1: string, word2: string): number {
    let left = 0;
    let right = this.bigramCount - 1;

    while (left <= right) {
      const mid = (left + right) >>> 1;
      const midW1 = this.getString(
        this.bigramW1Offsets[mid],
        this.bigramW1Lengths[mid]
      );

      if (midW1 < word1) {
        left = mid + 1;
      } else if (midW1 > word1) {
        right = mid - 1;
      } else {
        // word1 matches, compare word2
        const midW2 = this.getString(
          this.bigramW2Offsets[mid],
          this.bigramW2Lengths[mid]
        );

        if (midW2 === word2) {
          return mid;
        }
        if (midW2 < word2) {
          left = mid + 1;
        } else {
          right = mid - 1;
        }
      }
    }

    return -1;
  }

  /**
   * Get bigram frequency.
   * @returns Frequency count, or 0 if not found
   */
  bigramFreq(word1: string, word2: string): number {
    const idx = this.findBigram(word1.toLowerCase(), word2.toLowerCase());
    return idx === -1 ? 0 : this.bigramFreqs[idx];
  }

  /**
   * Alias for bigramFreq to satisfy BigramProvider interface.
   * @returns Frequency count, or 0 if not found
   */
  freq(word1: string, word2: string): number {
    return this.bigramFreq(word1, word2);
  }

  /**
   * Check if a word is known to the lemmatizer.
   */
  isKnown(word: string): boolean {
    return this.findWord(word.toLowerCase()) !== -1;
  }

  /**
   * Whether an unlisted word form resolves through a known tail
   * (froskmennirnir → frosk + maður). False for dictionary words.
   *
   * @param strict - Also require the head to consist of dictionary words
   */
  isCompound(word: string, strict = false): boolean {
    const normalized = word.toLowerCase();
    return (
      this.findWord(normalized) === -1 &&
      this.compoundReadings(normalized, strict) !== null
    );
  }

  /** Every word form in the model, in code-point order. */
  *wordForms(): Generator<string> {
    for (let i = 0; i < this.wordCount; i++) yield this.getWord(i);
  }

  /**
   * Get the total number of lemmas in the database.
   */
  get lemmaCountValue(): number {
    return this.lemmaCount;
  }

  /**
   * Get the total number of word forms.
   */
  get wordFormCount(): number {
    return this.wordCount;
  }

  /**
   * Get the total number of bigrams.
   */
  get bigramCountValue(): number {
    return this.bigramCount;
  }

  /**
   * Get raw buffer size (approximate memory usage).
   */
  get bufferSize(): number {
    return this.byteLength;
  }

  /**
   * Get all unique lemmas from the binary data.
   * Useful for compound splitting.
   */
  getAllLemmas(): string[] {
    const lemmas: string[] = [];
    for (let i = 0; i < this.lemmaCount; i++) {
      lemmas.push(this.getLemma(i));
    }
    return lemmas;
  }
}
