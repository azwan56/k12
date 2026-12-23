import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeNextReviewRecord,
  isMistakeDueForReview,
} from '../dailyMistakes';

test('spaced-repetition review intervals follow 1 -> 3 -> 7 days and support mastery/reset', () => {
  const t0 = Date.UTC(2026, 11, 23, 10, 0, 0);
  const day = 24 * 60 * 60 * 1000;

  // Unseen mistake is due immediately
  assert.equal(isMistakeDueForReview(undefined, t0), true);

  // First review -> +1 day
  const r1 = computeNextReviewRecord(undefined, 'reviewed', t0);
  assert.equal(r1.status, 'reviewing');
  assert.equal(r1.reviewCount, 1);
  assert.equal(r1.nextReviewAt, t0 + 1 * day);
  assert.equal(isMistakeDueForReview(r1, t0 + 12 * 60 * 60 * 1000), false);
  assert.equal(isMistakeDueForReview(r1, t0 + 1 * day), true);

  // Second review -> +3 days
  const r2 = computeNextReviewRecord(r1, 'reviewed', t0 + day);
  assert.equal(r2.reviewCount, 2);
  assert.equal(r2.nextReviewAt, t0 + 4 * day);

  // Third and fourth review -> capped at +7 days
  const r3 = computeNextReviewRecord(r2, 'reviewed', t0 + 4 * day);
  assert.equal(r3.reviewCount, 3);
  assert.equal(r3.nextReviewAt, t0 + 11 * day);
  const r4 = computeNextReviewRecord(r3, 'reviewed', t0 + 11 * day);
  assert.equal(r4.reviewCount, 4);
  assert.equal(r4.nextReviewAt, t0 + 18 * day);

  // Mastered -> never due again
  const m = computeNextReviewRecord(r4, 'mastered', t0 + 18 * day);
  assert.equal(m.status, 'mastered');
  assert.equal(m.nextReviewAt, null);
  assert.equal(isMistakeDueForReview(m, t0 + 365 * day), false);

  // Reset -> back to pending and due immediately
  const reset = computeNextReviewRecord(m, 'reset', t0 + 20 * day);
  assert.equal(reset.status, 'pending');
  assert.equal(reset.reviewCount, 0);
  assert.equal(reset.nextReviewAt, null);
  assert.equal(isMistakeDueForReview(reset, t0 + 20 * day), true);
});
