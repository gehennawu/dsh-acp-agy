import assert from 'node:assert/strict'
import test from 'node:test'

import { sessionOptions } from '../host/session-options.js'

const select = (id, category, currentValue, options) => ({
  id, category, type: 'select', currentValue, options,
})

test('choice descriptions survive normalization for the page to render', () => {
  const options = sessionOptions([
    select('mode', 'mode', 'default', [
      { value: 'default', name: 'Default', description: 'Ask before editing files.' },
      { value: 'auto', name: 'Auto', description: 'Auto mode is unavailable: the terminal sandbox cannot start.' },
      { value: 'plan', name: 'Plan' },
    ]),
  ])
  assert.deepEqual(options[0].choices, [
    { value: 'default', name: 'Default', description: 'Ask before editing files.' },
    { value: 'auto', name: 'Auto', description: 'Auto mode is unavailable: the terminal sandbox cannot start.' },
    { value: 'plan', name: 'Plan' },
  ])
})

test('descriptions are flattened to one bounded line and empty ones are omitted', () => {
  const options = sessionOptions([
    select('model', 'model', 'A', [
      { value: 'A', name: 'A', description: '  line one\nline two\t ' },
      { value: 'B', name: 'B', description: '   ' },
      { value: 'C', name: 'C', description: 42 },
      { value: 'D', name: 'D', description: 'x'.repeat(500) },
    ]),
  ])
  const choices = new Map(options[0].choices.map(choice => [choice.value, choice]))
  assert.equal(choices.get('A').description, 'line one line two')
  assert.equal(choices.has('B'), true)
  assert.equal(Object.hasOwn(choices.get('B'), 'description'), false)
  assert.equal(Object.hasOwn(choices.get('C'), 'description'), false)
  assert.equal(choices.get('D').description.length, 200)
})

test('grouped select options keep each value description', () => {
  const options = sessionOptions([
    select('thought_level', 'thought_level', 'Low', [
      { group: 'fast', name: 'Fast', options: [{ value: 'Low', name: 'Low', description: 'Quick replies.' }] },
      { group: 'deep', name: 'Deep', options: [{ value: 'High', name: 'High', description: 'More thinking time.' }] },
    ]),
  ])
  assert.deepEqual(options[0].choices, [
    { value: 'Low', name: 'Low', group: 'Fast', description: 'Quick replies.' },
    { value: 'High', name: 'High', group: 'Deep', description: 'More thinking time.' },
  ])
})

test('the synthesized current value carries no invented description', () => {
  const options = sessionOptions([
    select('thought_level', 'thought_level', 'Max', [{ value: 'Low', name: 'Low' }]),
  ])
  assert.deepEqual(options[0].choices, [
    { value: 'Low', name: 'Low' },
    { value: 'Max', name: 'Max' },
  ])
})

test('an option keeps its bounded overall description and group names', () => {
  const options = sessionOptions([
    {
      ...select('model', 'model', 'A', [
        { group: 'one', name: '  Group\nOne ', options: [{ value: 'A', name: 'A' }] },
        { group: 'two', name: 'Group Two', options: [{ value: 'B', name: 'B' }] },
      ]),
      description: '  Pick the model\nthis session runs.  ',
    },
  ])
  assert.equal(options[0].description, 'Pick the model this session runs.')
  assert.deepEqual(options[0].choices, [
    { value: 'A', name: 'A', group: 'Group One' },
    { value: 'B', name: 'B', group: 'Group Two' },
  ])
})

test('option descriptions and group names are bounded and empty ones are omitted', () => {
  const options = sessionOptions([
    {
      ...select('model', 'model', 'A', [
        { group: 'g', name: 'x'.repeat(500), options: [{ value: 'A', name: 'A' }] },
      ]),
      description: 42,
    },
  ])
  assert.equal(Object.hasOwn(options[0], 'description'), false)
  assert.equal(options[0].choices[0].group.length, 120)
})

test('groups and descriptions never widen the projected option kinds', () => {
  const options = sessionOptions([
    {
      ...select('temperature', 'Temperature', '1', [
        { group: 'wide', name: 'Wide', options: [{ value: '1', name: '1' }] },
      ]),
      description: 'Not a supported ACP category here.',
    },
  ])
  assert.deepEqual(options, [])
})
