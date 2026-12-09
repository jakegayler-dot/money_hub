// The GST return names its period however it's asked (Dec 9, #391: Andrew's tax agent tried period=2026-01-01,
// period=Q1 2026, start=, id= and got "Unknown GST period." for each; only period_start= was read).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { periodStartFrom } from '../lib/gstReturn.js';

test('every way of naming Q1 2026 finds it', () => {
  for (const q of [
    { period_start: '2026-01-01' }, { period: '2026-01-01' }, { start: '2026-01-01' }, { id: '2026-01-01' },
    { from: '2026-01-01' }, { period: 'Q1 2026' }, { period: 'q1-2026' }, { period: '2026 Q1' }, { period: '2026-Q1' },
    { period: '2026-02-15' }, { start: '2026-01-01', end: '2026-03-31' }, { period: '2026-03' },
  ]) assert.equal(periodStartFrom(q, 'quarterly'), '2026-01-01', JSON.stringify(q));
  assert.equal(periodStartFrom({ period: 'Q4 2026' }, 'quarterly'), '2026-10-01');
});

test('monthly and annual filers', () => {
  assert.equal(periodStartFrom({ period: '2026-03-20' }, 'monthly'), '2026-03-01');
  assert.equal(periodStartFrom({ period: '2026' }, 'annual'), '2026-01-01');
  assert.equal(periodStartFrom({ period: 'Q2 2026' }, 'annual'), '2026-01-01');
});

test('nothing named, or nonsense, is null', () => {
  assert.equal(periodStartFrom({}, 'quarterly'), null);
  assert.equal(periodStartFrom(undefined, 'quarterly'), null);
  assert.equal(periodStartFrom({ period: 'last quarter' }, 'quarterly'), null);
  assert.equal(periodStartFrom({ period: 'Q5 2026' }, 'quarterly'), null);
});
