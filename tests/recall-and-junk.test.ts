/**
 * Behaviour added with the name/rare flags and the compound resolver.
 * Runs against both models: what is indexed must not depend on the tier.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BinaryLemmatizer,
  CompoundSplitter,
  buildSearchQuery,
  createKnownLemmaFilter,
  extractIndexableLemmas,
  processText,
} from "../src/index.js";

const read = (name: string) => readFileSync(join(import.meta.dirname, "..", "data-dist", name));

describe.each(["lemma-is.core.bin", "lemma-is.bin"])("%s", (name) => {
  let lemmatizer: BinaryLemmatizer;
  let compoundSplitter: CompoundSplitter;
  const index = (text: string, options = {}) => [
    ...extractIndexableLemmas(text, lemmatizer, { compoundSplitter, ...options }),
  ];

  beforeAll(() => {
    lemmatizer = BinaryLemmatizer.loadFromBuffer(read(name));
    compoundSplitter = new CompoundSplitter(
      lemmatizer,
      createKnownLemmaFilter(lemmatizer.getAllLemmas())
    );
  });

  describe("unlisted compounds", () => {
    it.each([
      ["froskmennirnir", "froskmaður"],
      ["vindorkuverkefna", "vindorkuverkefni"],
      ["húsnæðislánareglum", "húsnæðislánaregla"],
      ["Suður-Afríkumenn", "suður-afríkumaður"],
    ])("%s → %s", (form, lemma) => {
      expect(index(form)).toContain(lemma);
      expect(buildSearchQuery(lemma, lemmatizer).groups.flat()).toContain(lemma);
    });

    it("needs a pronounceable head", () => {
      expect(lemmatizer.lemmatize("brandir")).not.toContain("brönd");
    });

    it("splits at the sensible seam", () => {
      expect(compoundSplitter.split("byrjunarliðinu").parts).toEqual(["byrjun", "lið"]);
      expect(compoundSplitter.split("lögreglustjóraembætti").parts).toEqual([
        "lögreglustjóri", "embætti", "lögregla", "stjóri",
      ]);
      expect(compoundSplitter.split("barnaverndaryfirvöldum").parts).toEqual(
        expect.arrayContaining(["barnavernd", "yfirvald"])
      );
    });
  });

  it("does not split what is not a compound", () => {
    for (const word of ["viðtal", "fyrirtæki", "Sigurður", "Jónsson", "þjófnaður", "laugardagur", "sérstaklega"]) {
      expect(compoundSplitter.split(word).isCompound, word).toBe(false);
    }
  });

  it("never gives a single word a lemma with a space in it", () => {
    // It would break to_tsquery and match nothing.
    const bad: string[] = [];
    for (const word of lemmatizer.wordForms()) {
      if (!word.includes(" ") && lemmatizer.lemmatize(word).some((l) => l.includes(" "))) bad.push(word);
    }
    expect(bad.slice(0, 10)).toEqual([]);
  }, 30_000);

  it("does not take an inflectional ending for a compound part", () => {
    expect(compoundSplitter.split("Vesalingarnir").parts).not.toContain("örn");
  });

  it("indexes acronyms", () => {
    expect(index("Þetta kom fram á BBC og hjá FH.")).toEqual(expect.arrayContaining(["bbc", "fh"]));
  });

  it("indexes abbreviations without their period", () => {
    expect(index("Þetta er lög nr. 5.")).toContain("nr");
  });

  it("keeps rare readings out of the index but in lookups", () => {
    expect(index("Hún á bíl.")).not.toContain("ær");
    expect(index("Hún á bíl.")).not.toContain("húnn");
    expect(index("Hún á bíl.")).toEqual(expect.arrayContaining(["hún", "eiga", "bíll"]));
    expect(index("Hún á bíl.", { rareReadings: true })).toContain("ær");
    expect(lemmatizer.lemmatize("á")).toContain("ær");
  });

  it("reads names only from capitalized words, and finds them either way", () => {
    expect(index("Ég talaði við Einar.")).toContain("einar");
    expect(buildSearchQuery("einar", lemmatizer).groups.flat()).toContain("einar");
    expect(processText("ein og einar", lemmatizer).at(-1)!.lemmas).not.toContain("einar");
  });

  it("keeps nouns and verbs spelled like a stopword lemma", () => {
    for (const [form, lemma] of [["sumarið", "sumar"], ["vorið", "vor"], ["minntist", "minna"], ["nam", "nema"]]) {
      expect(index(form, { removeStopwords: true }), form).toContain(lemma);
      expect(buildSearchQuery(form, lemmatizer, { removeStopwords: true }).groups.flat()).toContain(lemma);
    }
    expect(index("nema og við", { removeStopwords: true })).toEqual([]);
  });
});

describe("loadFromBuffer", () => {
  it("reads a Buffer in place", () => {
    const file = read("lemma-is.core.bin");
    const lemmatizer = BinaryLemmatizer.loadFromBuffer(file);
    expect(lemmatizer.bufferSize).toBe(file.byteLength);
    expect(lemmatizer.lemmatize("hestinum")).toContain("hestur");
  });

  it("accepts an ArrayBuffer and misaligned bytes", () => {
    const file = read("lemma-is.core.bin");
    const shifted = new Uint8Array(file.byteLength + 1);
    shifted.set(file, 1);
    for (const data of [new Uint8Array(file).buffer, shifted.subarray(1)]) {
      expect(BinaryLemmatizer.loadFromBuffer(data).lemmatize("hestinum")).toContain("hestur");
    }
  });
});
