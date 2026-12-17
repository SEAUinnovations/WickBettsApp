import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentStep, dockSteps, trainingBadge, type DockStrategy } from './strategyDock';

const s = (x: Partial<DockStrategy>): DockStrategy => ({ id: 'a', name: 'A', status: 'draft', ...x });

test('guided steps move along as the member goes', () => {
  assert.equal(currentStep(dockSteps([]))!.key, 'pick');
  assert.equal(currentStep(dockSteps([s({})]))!.key, 'attach');
  assert.equal(currentStep(dockSteps([s({ bot: 'futures' })]))!.key, 'adopt');
  assert.equal(currentStep(dockSteps([s({ bot: 'futures', status: 'adopted' })]))!.key, 'ticker');
  const training = s({ bot: 'futures', status: 'adopted', placements: [{ symbol: 'ES=F', enabled: true }], training: { closed: 4, ready: false, next: '16 more demo trades to go (4/20)' } });
  assert.equal(currentStep(dockSteps([training]))!.key, 'train');
  assert.match(dockSteps([training]).find((x) => x.key === 'live')!.body, /16 more/);
  const ready = { ...training, training: { closed: 20, ready: true, next: 'Ready for a live bot' } };
  assert.equal(currentStep(dockSteps([ready])), null);
});

test('badges', () => {
  assert.equal(trainingBadge(s({})).label, 'Review & adopt');
  assert.equal(trainingBadge(s({ status: 'adopted' })).label, 'Add a ticker');
  assert.equal(trainingBadge(s({ status: 'adopted', placements: [{ symbol: 'SPY', enabled: true }], training: { closed: 3, ready: false, next: '' } })).label, 'Demo 3 trades');
  assert.equal(trainingBadge(s({ status: 'adopted', placements: [{ symbol: 'SPY', enabled: true }], training: { closed: 20, ready: true, next: '' } })).tone, 'green');
});
