import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { installArabicValidation } from '../src/zodArabic.js';

/**
 * The same two Zod codes serve a number and a string, and the sentences differ.
 *
 * `too_small` and `too_big` were translated once, with words about text: «أقصر من المسموح» and
 * «أطول من المسموح». Zod raises them for a string under its length *and* for a number below its
 * minimum, so an operator typing `-5` into a purchase cost read «القيمة أقصر من المسموح — الحد 0»
 * — a sentence about a word, printed at a number. `issue.origin` carries which it is.
 *
 * These assertions are deliberately about the pair: whoever edits one sentence has to look at the
 * other, which is what stops the two from collapsing back into one.
 */
installArabicValidation();

const messageOf = (result: z.ZodSafeParseResult<unknown>): string => {
  assert.equal(result.success, false, 'the input was expected to be refused');
  return result.error.issues[0].message;
};

test('a number below its minimum is called small, not short', () => {
  const money = messageOf(z.number().nonnegative().safeParse(-5));
  assert.match(money, /أصغر من المسموح/);
  assert.doesNotMatch(money, /أقصر/);
  assert.match(money, /0/);
});

test('a number above its maximum is called large, not long', () => {
  const over = messageOf(z.number().max(100).safeParse(500));
  assert.match(over, /أكبر من المسموح/);
  assert.doesNotMatch(over, /أطول/);
});

test('a string under its length still reads short, and says how many characters', () => {
  const short = messageOf(z.string().min(3).safeParse('ab'));
  assert.match(short, /أقصر من المسموح/);
  assert.match(short, /3/);
  assert.match(short, /حرف/);
});

test('a string over its length still reads long', () => {
  const long = messageOf(z.string().max(5).safeParse('abcdefgh'));
  assert.match(long, /أطول من المسموح/);
  assert.match(long, /5/);
});

test('a positive-only number of zero reports the minimum it missed', () => {
  const zero = messageOf(z.number().positive().safeParse(0));
  assert.match(zero, /أصغر من المسموح/);
  assert.doesNotMatch(zero, /أقصر/);
});
