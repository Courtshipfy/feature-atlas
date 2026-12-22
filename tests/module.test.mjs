import test from 'node:test';
import assert from 'node:assert/strict';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    symlinkSync,
    writeFileSync
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildIndex} from '../index.mjs';

const modulePath = join(dirname(fileURLToPath(import.meta.url)), '..', 'module.mjs');

const headerSource = [
    '#pragma once',
    '',
    'class Cart',
    '{',
    'public:',
    '\tCart();',
    '\tvoid Add(int Amount);',
    '\tint Total() const;',
    '\tvoid Clear();',
    'private:',
    '\tint Sum;',
    '};',
    ''
].join('\n');

const cppSource = [
    '#include "Cart.h"',
    '',
    'Cart::Cart()',
    '{',
    '\tSum = 0;',
    '}',
    '',
    'void Cart::Add(int Amount)',
    '{',
    '\tSum += Amount;',
    '}',
    '',
    'int Cart::Total() const',
    '{',
    '\treturn Sum;',
    '}',
    '',
    'void Cart::Clear()',
    '{',
    '\tSum = 0;',
    '}',
    ''
].join('\n');

function createProject(t) {
    const base = mkdtempSync(join(tmpdir(), 'feature-atlas-test-'));
    t.after(() => rmSync(base, {recursive: true, force: true}));
    const root = join(base, 'project');
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(join(root, 'src'), {recursive: true});
    mkdirSync(elsewhere, {recursive: true});
    writeFileSync(join(root, 'src', 'Cart.h'), headerSource, 'utf8');
    writeFileSync(join(root, 'src', 'Cart.cpp'), cppSource, 'utf8');
    return {base, root, elsewhere};
}

function runCli(args, {cwd} = {}) {
    const result = spawnSync(process.execPath, [modulePath, ...args], {cwd, encoding: 'utf8'});
    assert.equal(result.error, undefined);
    return result;
}

function moduleFile(root, id = 'cart') {
    return join(root, '.feature-atlas', 'modules', `${id}.json`);
}

function readModule(root, id = 'cart') {
    return JSON.parse(readFileSync(moduleFile(root, id), 'utf8'));
}

function writeModule(root, module, id = 'cart') {
    writeFileSync(moduleFile(root, id), JSON.stringify(module, null, 2) + '\n', 'utf8');
}

function extractJson(text) {
    const start = text.indexOf('{');
    assert.notEqual(start, -1, 'expected JSON in CLI output');
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
        const c = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === '"') inString = false;
            continue;
        }
        if (c === '"') inString = true;
        else if (c === '{') depth++;
        else if (c === '}' && --depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
    throw new Error('unterminated JSON in CLI output');
}

function listFiles(dir) {
    const out = [];
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...listFiles(path));
        else out.push(path);
    }
    return out;
}

function scaffoldCart(root, extra = []) {
    const result = runCli([
        'scaffold', 'src/Cart', 'Cart', '--id', 'cart', '--title', 'Cart', '--root', root, ...extra
    ]);
    assert.equal(result.status, 0, result.stderr);
    return result;
}

function fillGuide(root) {
    const module = readModule(root);
    const groupId = module.groups[0][0];
    const names = Object.values(module.descriptions).flatMap(notes => Object.keys(notes));
    assert.deepEqual(names.slice().sort(), ['Add', 'Cart', 'Clear', 'Total']);
    module.groups = [[groupId, 'Overview', 'What does the cart do?', 'Tracks a running total.', 'Cart Add Total Clear']];
    module.descriptions = {
        [groupId]: Object.fromEntries(names.map(name => [name, `Responsible for ${name}.`]))
    };
    module.sections = {
        Add: [[groupId, 'Accumulate', 'Sum += Amount;']],
        Clear: [[groupId, 'Reset total', 'Sum = 0;']]
    };
    writeModule(root, module);
    return module;
}

function indexFingerprints(root, module) {
    const {data} = buildIndex(root, {}, null, module.baseline, module);
    return {data, fingerprints: Object.fromEntries(data.methods.map(m => [m.name, m.fingerprint]))};
}

test('scaffold creates a module for a plain C++ class with --title under --root', t => {
    const {root, elsewhere} = createProject(t);
    const result = runCli([
        'scaffold', 'src/Cart', 'Cart', '--id', 'cart', '--title', 'Shopping Cart', '--root', root
    ], {cwd: elsewhere});
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(moduleFile(root)));
    assert.equal(existsSync(join(elsewhere, '.feature-atlas')), false);

    const module = readModule(root);
    assert.equal(module.id, 'cart');
    assert.equal(module.title, 'Shopping Cart');
    assert.equal(module.className, 'Cart');
    assert.equal(module.component, 'src/Cart');
    assert.ok(Array.isArray(module.groups) && module.groups.length > 0);
    assert.ok(module.descriptions && typeof module.descriptions === 'object');
    assert.deepEqual(module.sections, {});
    assert.deepEqual(module.baseline, {});
    assert.ok(Array.isArray(module.inherited));
    assert.ok(Array.isArray(module.receivers));
    const names = Object.values(module.descriptions).flatMap(notes => Object.keys(notes));
    assert.deepEqual(names.slice().sort(), ['Add', 'Cart', 'Clear', 'Total']);
});

test('scaffold defaults --root to the working directory and writes under .feature-atlas/modules', t => {
    const {root} = createProject(t);
    const result = runCli(['scaffold', 'src/Cart', 'Cart', '--id', 'cart'], {cwd: root});
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(moduleFile(root)));
});

test('scaffold --dry-run prints the module without writing files', t => {
    const {root} = createProject(t);
    const result = runCli([
        'scaffold', 'src/Cart', 'Cart', '--id', 'cart', '--title', 'Dry Cart', '--root', root, '--dry-run'
    ]);
    assert.equal(result.status, 0, result.stderr);
    const module = extractJson(result.stdout);
    assert.equal(module.id, 'cart');
    assert.equal(module.title, 'Dry Cart');
    assert.equal(module.className, 'Cart');
    assert.equal(module.component, 'src/Cart');
    assert.equal(existsSync(moduleFile(root)), false);
    assert.equal(existsSync(join(root, '.feature-atlas')), false);
});

test('scaffold refuses to overwrite an existing module unless --force is passed', t => {
    const {root} = createProject(t);
    scaffoldCart(root);
    const existing = readModule(root);
    existing.title = 'Edited by hand';
    writeModule(root, existing);
    const before = readFileSync(moduleFile(root), 'utf8');

    const blocked = runCli([
        'scaffold', 'src/Cart', 'Cart', '--id', 'cart', '--title', 'Cart', '--root', root
    ]);
    assert.notEqual(blocked.status, 0);
    assert.equal(readFileSync(moduleFile(root), 'utf8'), before);

    const forced = runCli([
        'scaffold', 'src/Cart', 'Cart', '--id', 'cart', '--title', 'Replaced', '--root', root, '--force'
    ]);
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(readModule(root).title, 'Replaced');
});

test('scaffold rejects module ids that traverse outside the modules directory', t => {
    const {base, root} = createProject(t);
    for (const id of ['../escape', '..\\escape', '../../escape']) {
        const result = runCli([
            'scaffold', 'src/Cart', 'Cart', '--id', id, '--title', 'Escape', '--root', root
        ]);
        assert.notEqual(result.status, 0, `id ${id} should be rejected`);
    }
    assert.deepEqual(listFiles(base).filter(path => path.endsWith('.json')), []);
});

test('default modules directory linked outside the project is rejected before any write', t => {
    for (const layout of ['feature-atlas', 'modules']) {
        const {base, root, elsewhere} = createProject(t);
        const outsideMods = layout === 'feature-atlas' ? join(elsewhere, 'modules') : elsewhere;
        if (layout === 'feature-atlas') {
            symlinkSync(elsewhere, join(root, '.feature-atlas'), 'junction');
        } else {
            mkdirSync(join(root, '.feature-atlas'));
            symlinkSync(elsewhere, join(root, '.feature-atlas', 'modules'), 'junction');
        }
        const scaffold = runCli(['scaffold', 'src/Cart', 'Cart', '--id', 'cart', '--root', root]);
        assert.notEqual(scaffold.status, 0, layout);
        assert.equal(existsSync(join(outsideMods, 'cart.json')), false, layout);
        assert.deepEqual(listFiles(base).filter(path => path.endsWith('.json')), [], layout);

        mkdirSync(outsideMods, {recursive: true});
        const seeded = join(outsideMods, 'cart.json');
        writeFileSync(seeded, '{"id":"cart"}\n', 'utf8');
        const validated = runCli(['validate', 'cart', '--root', root]);
        assert.notEqual(validated.status, 0, layout);
        const accepted = runCli(['baseline', 'cart', '--accept', '--root', root]);
        assert.notEqual(accepted.status, 0, layout);
        assert.equal(readFileSync(seeded, 'utf8'), '{"id":"cart"}\n', layout);
    }
});

test('explicit --modules still writes to a directory outside the project', t => {
    const {root, elsewhere} = createProject(t);
    const result = runCli([
        'scaffold', 'src/Cart', 'Cart', '--id', 'cart', '--title', 'Cart', '--root', root, '--modules', elsewhere
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(join(elsewhere, 'cart.json')));
});

test('guided module validates, baseline --accept records fingerprints matching buildIndex', t => {
    const {root} = createProject(t);
    scaffoldCart(root);
    fillGuide(root);

    const before = runCli(['validate', 'cart', '--root', root]);
    assert.equal(before.status, 0, before.stdout + before.stderr);

    const module = readModule(root);
    const {fingerprints} = indexFingerprints(root, module);
    assert.deepEqual(Object.keys(fingerprints).sort(), ['Add', 'Cart', 'Clear', 'Total']);

    const accepted = runCli(['baseline', 'cart', '--accept', '--root', root]);
    assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
    const updated = readModule(root);
    assert.deepEqual(Object.keys(updated.baseline).sort(), Object.keys(fingerprints).sort());
    for (const [name, fingerprint] of Object.entries(fingerprints)) {
        assert.match(updated.baseline[name], /^[0-9a-f]{64}$/);
        assert.equal(updated.baseline[name], fingerprint, `CLI baseline and buildIndex differ for ${name}`);
    }

    const after = runCli(['validate', 'cart', '--root', root]);
    assert.equal(after.status, 0, after.stdout + after.stderr);
    const settled = indexFingerprints(root, updated);
    assert.ok(settled.data.methods.every(method => method.stale === false));
});

test('validate fails when a section anchor disappears from the function body', t => {
    const {root} = createProject(t);
    scaffoldCart(root);
    fillGuide(root);
    assert.equal(runCli(['baseline', 'cart', '--accept', '--root', root]).status, 0);
    assert.equal(runCli(['validate', 'cart', '--root', root]).status, 0);

    const cppPath = join(root, 'src', 'Cart.cpp');
    const changed = cppSource.replace('\tSum += Amount;', '\tSum = Sum + Amount;');
    assert.notEqual(changed, cppSource);
    writeFileSync(cppPath, changed, 'utf8');

    const result = runCli(['validate', 'cart', '--root', root]);
    assert.notEqual(result.status, 0);
});

test('baseline drift is detected and baseline --accept refreshes only changed fingerprints', t => {
    const {root} = createProject(t);
    scaffoldCart(root);
    fillGuide(root);
    assert.equal(runCli(['baseline', 'cart', '--accept', '--root', root]).status, 0);
    const accepted = readModule(root);

    const cppPath = join(root, 'src', 'Cart.cpp');
    const changed = cppSource.replace('\treturn Sum;', '\treturn Sum + 1;');
    assert.notEqual(changed, cppSource);
    writeFileSync(cppPath, changed, 'utf8');

    const drifted = indexFingerprints(root, accepted);
    const total = drifted.data.methods.find(method => method.name === 'Total');
    assert.equal(total.stale, true);
    assert.notEqual(total.fingerprint, accepted.baseline.Total);
    assert.deepEqual(
        drifted.data.methods.filter(method => method.stale).map(method => method.name),
        ['Total']
    );

    const refreshed = runCli(['baseline', 'cart', '--accept', '--root', root]);
    assert.equal(refreshed.status, 0, refreshed.stdout + refreshed.stderr);
    const updated = readModule(root);
    assert.equal(updated.baseline.Total, total.fingerprint);
    for (const name of ['Add', 'Cart', 'Clear']) {
        assert.equal(updated.baseline[name], accepted.baseline[name]);
    }

    const result = runCli(['validate', 'cart', '--root', root]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const settled = indexFingerprints(root, updated);
    assert.ok(settled.data.methods.every(method => method.stale === false));
});
