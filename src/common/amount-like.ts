/**
 * Text that names a money amount (business rule 1: only the pricing engine
 * produces a price). Used by the chat gate and the offer editor.
 */
/** Number words, for amounts written out ("two and a half crore"). */
const NUMBER_WORD =
  '(?:a|few|several|half|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)';
const AMOUNT_LIKE = new RegExp(
  [
    '[₹$€£]',
    // A number word, up to three more words, then lakh or crore.
    `\\b${NUMBER_WORD}(?:[\\s-]+[a-z]+){0,3}?[\\s-]+(?:lakhs?|lacs?|crores?)\\b`,
    '\\b(?:rs|inr|usd|eur|gbp|rupees?|dollars?|euros?)\\b',
    '\\d[\\d,.]*\\s*(?:lakhs?|lacs?|crores?|cr|k|m|mn|thousand|hundred|million)\\b',
    '\\d{1,3}(?:,\\d{2,3})+',
    // A long number, unless it is a standalone year (1900-2099: "Winter 2026", "2026-12-31").
    '(?<![\\d,.])(?!(?:19|20)\\d{2}(?!\\d))\\d{4,}',
  ].join('|'),
  'i',
);

/** True when the text names an amount: a currency sign or word, lakh or crore, or a long number. A percentage ("10% off") is not one. */
export function statesAnAmount(text: string): boolean {
  return AMOUNT_LIKE.test(text);
}
