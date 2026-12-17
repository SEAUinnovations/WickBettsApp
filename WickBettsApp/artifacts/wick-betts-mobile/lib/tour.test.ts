import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alreadyDone, currentStep, STEPS, stepLabel, type TourFacts } from './tour';

const none: TourFacts = { unlocked: false, profileDone: false, agreed: false, adopted: false, placed: false, approved: false };
const id = (f: TourFacts, welcomed = true) => STEPS[currentStep(f, welcomed)].id;

test('walks the steps in order', () => {
  assert.equal(id(none, false), 'welcome');
  assert.equal(id(none), 'unlock');
  assert.equal(id({ ...none, unlocked: true }), 'build');
  assert.equal(id({ ...none, unlocked: true, profileDone: true }), 'agree');
  assert.equal(id({ ...none, unlocked: true, profileDone: true, agreed: true }), 'adopt');
  assert.equal(id({ ...none, unlocked: true, profileDone: true, agreed: true, adopted: true }), 'place');
  assert.equal(id({ ...none, unlocked: true, profileDone: true, agreed: true, adopted: true, placed: true }), 'approve');
  const all = { unlocked: true, profileDone: true, agreed: true, adopted: true, placed: true, approved: true };
  assert.equal(id(all), 'done');
  assert.equal(alreadyDone(all), true);
  assert.equal(alreadyDone({ ...all, placed: false }), false);
});

test('an earlier step undone comes first', () => {
  assert.equal(id({ ...none, unlocked: true, agreed: true, adopted: true }), 'build');
});

test('labels', () => {
  assert.equal(stepLabel(0), 'Step 1 of 7');
  assert.equal(stepLabel(6), 'Step 7 of 7');
  assert.equal(stepLabel(7), 'All done');
});
