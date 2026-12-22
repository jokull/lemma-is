#!/usr/bin/env node
/**
 * Retrieval evaluation against gold-lemmatized corpora.
 *
 * Lemma accuracy punishes harmless annotation differences (gold "fyrr" vs
 * BÍN "snemma"). What search needs is that every inflection of a word finds
 * every other. So: each sentence is a document, each attested (form, gold
 * lemma) pair of a content word is a query, typed in lowercase as users do. A
 * sentence is relevant when it contains the gold lemma.
 *
 * - citation: query is the gold lemma
 * - form:     query is an attested inflected form
 * - names:    citation queries for proper nouns only
 * - oov:      citation queries whose lemma has a form the model does not know
 *
 * Whole-word terms are scored; compound-part hits (lán → húsnæðislán) are
 * intended behaviour that gold lemmas cannot judge, so parts are left out of
 * precision and reported as index cost instead (partsPerWord). junkPerWord is
 * the number of whole-word terms per word that are no lemma of the sentence.
 *
 * Tune on dev splits. Test splits are for confirming a finished change.
 *
 *   node --import=tsx scripts/benchmark/retrieval-eval.ts --candidate data-dist/lemma-is.core.bin [--split dev|test] [--show-misses 40] [--json]
 *
 * Corpora (see EXPERIMENTS.md): data/ud/{GC,PUD,Modern}, data/ifd/ifd.jsonl
 */
import { readFileSync } from "node:fs";
import {
  BinaryLemmatizer,
  CompoundSplitter,
  buildSearchQuery,
  createKnownLemmaFilter,
  processText,
} from "../../src/index.js";

interface GoldToken { form: string; lemma: string; pos: string }
interface GoldDoc { text: string; tokens: GoldToken[] }

const argv = process.argv.slice(2);
const arg = (name: string, fallback = "") => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const split = arg("split", "dev");
const candidate = arg("candidate", "data-dist/lemma-is.bin");
const showMisses = Number(arg("show-misses", "0"));
const only = arg("corpus");

function readConllu(path: string): GoldDoc[] {
  const docs: GoldDoc[] = [];
  for (const block of readFileSync(path, "utf-8").split(/\n\n+/)) {
    let text = "";
    const tokens: GoldToken[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("# text = ")) text = line.slice(9);
      const c = line.split("\t");
      if (c.length > 5 && /^\d+$/.test(c[0])) {
        // PUD tags names NOUN and marks them only in XPOS (nhfþgs).
        const name = c[3] === "NOUN" && /^n.*s$/.test(c[4]) && /^\p{Lu}/u.test(c[2]);
        tokens.push({ form: c[1], lemma: c[2], pos: name ? "PROPN" : c[3] });
      }
    }
    if (text && tokens.length) docs.push({ text, tokens });
  }
  return docs;
}

/** IFD documents alternate between dev and test; every 4th sentence keeps it quick. */
function readIfd(path: string, wantDev: boolean): GoldDoc[] {
  const rows = readFileSync(path, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  const ids = [...new Set(rows.map((r) => r.docId as string))].sort();
  const keep = new Set(ids.filter((_, i) => (i % 2 === 0) === wantDev));
  const tag: Record<string, string> = { n: "NOUN", s: "VERB", l: "ADJ" };
  return rows
    .filter((r) => keep.has(r.docId))
    .filter((_, i) => i % 4 === 0)
    .map((r) => ({
      text: r.tokens.map((t: GoldToken) => t.form).join(" "),
      tokens: r.tokens.map((t: GoldToken) => ({
        form: t.form,
        lemma: t.lemma,
        pos: t.pos[0] === "n" && /-s$|s$/.test(t.pos) && /^\p{Lu}/u.test(t.lemma) ? "PROPN" : tag[t.pos[0]] ?? "X",
      })),
    }));
}

const corpora: Record<string, () => GoldDoc[]> =
  split === "dev"
    ? {
        gc: () => readConllu("data/ud/GC/is_gc-ud-train.conllu"),
        ifd: () => readIfd("data/ifd/ifd.jsonl", true),
      }
    : {
        gc: () => [
          ...readConllu("data/ud/GC/is_gc-ud-dev.conllu"),
          ...readConllu("data/ud/GC/is_gc-ud-test.conllu"),
        ],
        pud: () => readConllu("data/ud/PUD/is_pud-ud-test.conllu"),
        modern: () => readConllu("data/ud/Modern/is_modern-ud-test.conllu"),
        ifd: () => readIfd("data/ifd/ifd.jsonl", false),
      };

const file = readFileSync(candidate);
const lemmatizer = BinaryLemmatizer.loadFromBuffer(file);
const compoundSplitter = new CompoundSplitter(
  lemmatizer,
  createKnownLemmaFilter(lemmatizer.getAllLemmas())
);
const options = { compoundSplitter };

const CONTENT = new Set(["NOUN", "PROPN", "VERB", "ADJ"]);
const LETTERS = /^\p{L}[\p{L}-]*\p{L}$/u;

interface Tally { hit: number; relevant: number; retrieved: number; queries: number; macroRecall: number; macroPrecision: number }
const tally = (): Tally => ({ hit: 0, relevant: 0, retrieved: 0, queries: 0, macroRecall: 0, macroPrecision: 0 });
const summary = (t: Tally) => {
  const recall = t.hit / t.relevant;
  const precision = t.hit / t.retrieved;
  const pct = (x: number) => Math.round(x * 10000) / 100;
  return {
    queries: t.queries,
    recall: pct(recall),
    macroRecall: pct(t.macroRecall / t.queries),
    precision: pct(precision),
    macroPrecision: pct(t.macroPrecision / t.queries),
    f1: pct((2 * recall * precision) / (recall + precision)),
  };
};

const report: Record<string, unknown> = {};
for (const [name, load] of Object.entries(corpora)) {
  if (only && only !== name) continue;
  let docs: GoldDoc[];
  try {
    docs = load();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    console.error(`skipping ${name}: corpus not downloaded`);
    continue;
  }

  const postings = new Map<string, Set<number>>();
  const relevant = new Map<string, Set<number>>();
  const forms = new Map<string, Set<string>>();
  const names = new Set<string>();
  const oov = new Set<string>();
  let words = 0;
  let terms = 0;
  let junk = 0;
  let parts = 0;

  docs.forEach((doc, id) => {
    const gold = new Set(doc.tokens.map((t) => t.lemma.replaceAll("-", "").toLowerCase()));
    const wholeWordTerms = new Set<string>();
    for (const token of processText(doc.text, lemmatizer, options)) {
      if (token.kind !== "word") continue;
      words++;
      terms += new Set(token.lemmas).size;
      const own = new Set(lemmatizer.lemmatize(token.original, { rareReadings: false }));
      const partLemmas = new Set(token.compoundLemmas ?? []);
      parts += partLemmas.size;
      for (const lemma of token.lemmas) {
        if (partLemmas.has(lemma) && !own.has(lemma)) continue;
        wholeWordTerms.add(lemma);
        let ids = postings.get(lemma);
        if (!ids) postings.set(lemma, (ids = new Set()));
        ids.add(id);
      }
    }
    for (const term of wholeWordTerms) if (!gold.has(term.replaceAll("-", ""))) junk++;
    for (const { form, lemma, pos } of doc.tokens) {
      if (!CONTENT.has(pos) || !LETTERS.test(lemma) || !LETTERS.test(form)) continue;
      // GreynirCorpus marks compound seams in lemmas (leiguverðs → leigu-verð).
      const key = (form.includes("-") ? lemma : lemma.replaceAll("-", "")).toLowerCase();
      let ids = relevant.get(key);
      if (!ids) {
        relevant.set(key, (ids = new Set()));
        forms.set(key, new Set());
      }
      ids.add(id);
      forms.get(key)!.add(form.toLowerCase());
      if (pos === "PROPN") names.add(key);
      if (!lemmatizer.isKnown(form)) oov.add(key);
    }
  });

  // Search with whole-word terms only, matching how the postings were built.
  const cache = new Map<string, Set<number>>();
  const search = (query: string): Set<number> => {
    const cached = cache.get(query);
    if (cached) return cached;
    let result: Set<number> | null = null;
    for (const group of buildSearchQuery(query, lemmatizer).groups) {
      const ids = new Set(group.flatMap((term) => [...(postings.get(term) ?? [])]));
      result = result ? new Set([...result].filter((id) => ids.has(id))) : ids;
    }
    cache.set(query, result ?? new Set());
    return cache.get(query)!;
  };

  const scores = { citation: tally(), form: tally(), names: tally(), oov: tally() };
  const misses: { query: string; missed: number; example: string }[] = [];
  for (const [lemma, ids] of relevant) {
    const score = (query: string, into: Tally[]) => {
      const found = search(query);
      let hit = 0;
      for (const id of ids) if (found.has(id)) hit++;
      for (const t of into) {
        t.queries++;
        t.hit += hit;
        t.relevant += ids.size;
        t.retrieved += found.size;
        t.macroRecall += hit / ids.size;
        t.macroPrecision += found.size ? hit / found.size : 0;
      }
      return hit;
    };
    const into = [scores.citation];
    if (names.has(lemma)) into.push(scores.names);
    if (oov.has(lemma)) into.push(scores.oov);
    const hit = score(lemma, into);
    if (hit < ids.size) {
      misses.push({
        query: lemma,
        missed: ids.size - hit,
        example: [...forms.get(lemma)!].slice(0, 4).map((f) => `${f}→${lemmatizer.lemmatize(f).slice(0, 4)}`).join(" "),
      });
    }
    for (const form of forms.get(lemma)!) if (form !== lemma) score(form, [scores.form]);
  }

  report[name] = {
    docs: docs.length,
    words,
    termsPerWord: Math.round((terms / words) * 1000) / 1000,
    junkPerWord: Math.round((junk / words) * 1000) / 1000,
    partsPerWord: Math.round((parts / words) * 1000) / 1000,
    ...Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, summary(v)])),
  };
  if (showMisses) {
    misses.sort((a, b) => b.missed - a.missed);
    console.log(`\n${name}: top misses (citation query → sentences missed)`);
    for (const m of misses.slice(0, showMisses)) {
      console.log(`${m.missed}\t${m.query} ⇒ ${lemmatizer.lemmatize(m.query)}\t${m.example}`);
    }
  }
}

if (argv.includes("--json")) {
  console.log(JSON.stringify({ candidate, split, report }));
} else {
  console.log(`${candidate} (${split})`);
  for (const [name, r] of Object.entries(report) as [string, Record<string, any>][]) {
    console.log(`  ${name}: ${r.docs} docs, ${r.words} words, ${r.termsPerWord} terms/word, ${r.junkPerWord} junk/word, ${r.partsPerWord} parts/word`);
    for (const k of ["citation", "form", "names", "oov"]) {
      const s = r[k];
      console.log(`    ${k.padEnd(9)} R ${s.recall}  macroR ${s.macroRecall}  P ${s.precision}  macroP ${s.macroPrecision}  F1 ${s.f1}  (${s.queries} queries)`);
    }
  }
}
