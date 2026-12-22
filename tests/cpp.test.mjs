import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildIndex} from '../index.mjs';

const header = [
    '#pragma once',
    '#include <vector>',
    '',
    'struct Item',
    '{',
    '\tint Quantity;',
    '};',
    '',
    'class Inv',
    '{',
    'public:',
    '\tvoid Add(int Value);',
    '\tint Total() const;',
    '\tvoid Clear();',
    '\tvoid Same();',
    '\tvoid Ping();',
    '\tvoid Multi();',
    '\tvoid VectorOps();',
    '\tvoid Indexed();',
    'private:',
    '\tstd::vector<Item> Items;',
    '\tint Count;',
    '};',
    ''
].join('\n');

const cpp = [
    '#include "Inv.h"',
    '',
    'void Inv::Add(int Value) {',
    '\tCount += Value;',
    '\tTotal();',
    '}',
    '',
    'int Inv::Total() const { return Count; }',
    '',
    'void Inv::Clear() { Count = 0; }',
    '',
    'void Inv::Same() { Add(1); Count++; }',
    '',
    'void Inv::Ping() { Ping(); }',
    '',
    'void Inv::Multi()',
    '{',
    '\tAdd(2);',
    '}',
    '',
    'void Inv::VectorOps()',
    '{',
    '\tItems.push_back({1});',
    '\tItems.emplace_back();',
    '\tItems.erase(Items.begin());',
    '\tItems.clear();',
    '\tItems.insert(Items.begin(), {2});',
    '\tItems[0] = {3};',
    '}',
    '',
    'void Inv::Indexed()',
    '{',
    '\tint n = Items.size();',
    '\tItems[0].Quantity -= 2;',
    '\tItems[1].Quantity = 5;',
    '}',
    ''
].join('\n');

function analyze() {
    const root = mkdtempSync(join(tmpdir(), 'feature-atlas-cpp-'));
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'Inv.h'), header);
    writeFileSync(join(root, 'src', 'Inv.cpp'), cpp);
    try {
        const config = {className: 'Inv', component: 'src/Inv'};
        return buildIndex(root, {}, null, {}, config).data;
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
}

const data = analyze();
const byName = name => data.methods.find(m => m.name === name);
const lineOf = text => cpp.split('\n').findIndex(l => l.includes(text)) + 1;

test('same-line brace analyzes body on the signature line', () => {
    const same = byName('Same');
    assert.deepEqual(same.calls.map(c => [c.name, c.at.line]), [['Add', lineOf('void Inv::Same')]]);
    assert.deepEqual(same.state.map(s => [s.name, s.write]), [['Count', true]]);
    assert.equal(same.calls[0].at.line, same.at.line);
});

test('single-line method is analyzed', () => {
    const total = byName('Total');
    assert.deepEqual(total.state.map(s => [s.name, s.write]), [['Count', false]]);
    assert.equal(total.state[0].at.line, lineOf('int Inv::Total'));
    assert.deepEqual(byName('Clear').state.map(s => [s.name, s.write]), [['Count', true]]);
});

test('multi-line signature and body offsets are exact', () => {
    const add = byName('Add');
    assert.deepEqual(add.state.map(s => [s.name, s.write, s.at.line]), [['Count', true, lineOf('Count += Value')]]);
    assert.deepEqual(add.calls.map(c => [c.name, c.at.line]), [['Total', lineOf('\tTotal();')]]);
    const multi = byName('Multi');
    assert.deepEqual(multi.calls.map(c => [c.name, c.at.line]), [['Add', lineOf('\tAdd(2);')]]);
});

test('signature is skipped so methods have no self call', () => {
    assert.deepEqual(byName('Ping').calls, []);
    assert.deepEqual(byName('Add').calls.map(c => c.name), ['Total']);
});

test('vector mutators and indexed member writes are writes, size() is a read', () => {
    const ops = byName('VectorOps');
    const items = ops.state.filter(s => s.name === 'Items');
    assert.equal(items.length, 6);
    assert.ok(items.every(s => s.write));
    const indexed = byName('Indexed').state.filter(s => s.name === 'Items');
    assert.deepEqual(indexed.map(s => [s.write, s.at.line]), [[false, lineOf('Items.size()')],
        [true, lineOf('.Quantity -= 2')], [true, lineOf('.Quantity = 5')]]);
});
