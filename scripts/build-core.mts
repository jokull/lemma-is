#!/usr/bin/env node
/**
 * Build the compact core binary from the full one.
 *
 * Every form in core has to earn its bytes. In order:
 *  1. forms seen in the unigram corpus, most frequent first
 *  2. unseen inflections, by how often their lemma is seen per form, so
 *     frequent words get complete paradigms
 * skipping forms the runtime already resolves on its own: an inflected
 * compound follows its last constituent, so "húsnæðislánunum" needs no entry
 * while "lánunum" has one. What is skipped is checked against the finished
 * dictionary with the real runtime, and put back if it resolves differently.
 * Common headwords are never skipped; see isBuildingBlock.
 *
 *   node --import=tsx scripts/build-core.mts [--forms 350000] [--source data-dist/lemma-is.bin] [--output data-dist/lemma-is.core.bin]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { BinaryLemmatizer, type LemmaWithPOS } from "../src/index.js";

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const maxForms = Number(arg("forms", "350000"));
const source = arg("source", "data-dist/lemma-is.bin");
const output = arg("output", "data-dist/lemma-is.core.bin");

const MAGIC = 0x4c454d41;
const VERSION_COMPACT = 3;
const RARE_FLAG = 0x40000000;
const NAME_FLAG = 0x80000000;
const MIN_DERIVED_LENGTH = 8;
const COMMON_HEADWORD_RANK = 20_000;
const POS_CODES = ["no", "so", "lo", "ao", "fs", "fn", "st", "to", "gr", "uh"];

const full = BinaryLemmatizer.loadFromBuffer(readFileSync(source));
const unigrams: Record<string, number> = JSON.parse(
  gunzipSync(readFileSync("data-dist/unigrams.json.gz")).toString("utf-8")
);
const byCodePoint = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// Rank candidates.
const forms = [...full.wordForms()];
const seen = forms
  .filter((w) => unigrams[w] > 0)
  .sort((a, b) => unigrams[b] - unigrams[a] || byCodePoint(a, b));
const lemmaMass = new Map<string, number>();
for (const word of seen) {
  const lemmas = full.lemmatize(word);
  for (const lemma of lemmas) {
    lemmaMass.set(lemma, (lemmaMass.get(lemma) ?? 0) + unigrams[word] / lemmas.length);
  }
}
const paradigmSize = new Map<string, number>();
const unseen: { word: string; lemmas: string[] }[] = [];
for (const word of forms) {
  const lemmas = full.lemmatize(word);
  for (const lemma of lemmas) paradigmSize.set(lemma, (paradigmSize.get(lemma) ?? 0) + 1);
  if (!unigrams[word]) unseen.push({ word, lemmas });
}
const ranked = [
  ...seen,
  ...unseen
    .map(({ word, lemmas }) => ({
      word,
      score: Math.max(...lemmas.map((l) => (lemmaMass.get(l) ?? 0) / paradigmSize.get(l)!)),
    }))
    .sort((a, b) => b.score - a.score || byCodePoint(a.word, b.word))
    .map(({ word }) => word),
];
console.log(`${forms.length} forms, ${seen.length} seen in corpus, ${unseen.length} unseen`);

// Dropping a form must not change what gets indexed.
const indexed = (l: BinaryLemmatizer, word: string) => l.lemmatize(word, { rareReadings: false });
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Common headwords and short words always get an entry: the splitter and the
 * compound resolver need them as constituents, with their real rank.
 */
const isBuildingBlock = (word: string) =>
  word.length < MIN_DERIVED_LENGTH ||
  full.lemmatizeWithPOS(word).some((r) => r.lemma === word && r.rank! < COMMON_HEADWORD_RANK);

function serialize(words: string[]): Uint8Array {
  const entriesByWord = new Map<string, LemmaWithPOS[]>();
  const rank = new Map<string, number>();
  for (const word of words) {
    const readings = full.lemmatizeWithPOS(word);
    entriesByWord.set(word, readings);
    for (const r of readings) rank.set(r.lemma, r.rank!);
  }
  // Lemma order doubles as frequency rank; keep the order of the full model.
  const lemmas = [...rank.keys()].sort((a, b) => rank.get(a)! - rank.get(b)!);
  const lemmaIndex = new Map(lemmas.map((l, i) => [l, i]));
  const sorted = [...words].sort(byCodePoint);

  const pool: Buffer[] = [];
  const offsets = new Map<string, [number, number]>();
  let poolSize = 0;
  const intern = (s: string): [number, number] => {
    let at = offsets.get(s);
    if (!at) {
      const bytes = Buffer.from(s, "utf-8");
      offsets.set(s, (at = [poolSize, bytes.length]));
      pool.push(bytes);
      poolSize += bytes.length;
    }
    return at;
  };
  const lemmaAt = lemmas.map(intern);
  const wordAt = sorted.map(intern);
  const align = (n: number) => (n + 3) & ~3;

  const entries: number[] = [];
  const entryOffsets = [0];
  for (const word of sorted) {
    for (const r of entriesByWord.get(word)!) {
      const pos = POS_CODES.indexOf(r.pos);
      const packed = (lemmaIndex.get(r.lemma)! << 4) | (pos === -1 ? 10 : pos);
      entries.push((packed | (r.isName ? NAME_FLAG : 0) | (r.isRare ? RARE_FLAG : 0)) >>> 0);
    }
    entryOffsets.push(entries.length);
  }

  const u32 = (values: number[]) => new Uint8Array(new Uint32Array(values).buffer);
  const u8 = (values: number[]) => {
    const out = new Uint8Array(align(values.length));
    out.set(values);
    return out;
  };
  const strings = new Uint8Array(align(poolSize));
  strings.set(Buffer.concat(pool));
  return Buffer.concat([
    u32([MAGIC, VERSION_COMPACT, strings.length, lemmas.length, sorted.length, entries.length, 0, 0]),
    strings,
    u32(lemmaAt.map(([o]) => o)),
    u8(lemmaAt.map(([, n]) => n)),
    u32(wordAt.map(([o]) => o)),
    u8(wordAt.map(([, n]) => n)),
    u32(entryOffsets),
    u32(entries),
  ]);
}

// Select, then verify what was skipped against the result.
const required = new Set<string>();
let bytes: Uint8Array = new Uint8Array();
for (let round = 1; ; round++) {
  const selected = new Set(required);
  const skipped: string[] = [];
  for (const word of ranked) {
    if (selected.size >= maxForms) break;
    if (selected.has(word)) continue;
    const derived = isBuildingBlock(word) ? null : full.resolveCompound(word);
    if (derived && sameSet(derived, indexed(full, word))) skipped.push(word);
    else selected.add(word);
  }
  bytes = serialize([...selected]);
  const core = BinaryLemmatizer.loadFromBuffer(bytes);
  const wrong = skipped.filter((w) => !core.isCompound(w) || !sameSet(indexed(core, w), indexed(full, w)));
  console.log(
    `round ${round}: ${selected.size} forms, ${skipped.length} derived at runtime, ${wrong.length} need an entry, ${(bytes.length / 1e6).toFixed(2)} MB`
  );
  // Late rounds only trade a few rare forms against each other.
  if (wrong.length < skipped.length * 0.002 || round === 6) break;
  for (const word of wrong) required.add(word);
}
writeFileSync(output, bytes);
console.log(`wrote ${output}`);
