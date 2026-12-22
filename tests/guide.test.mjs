import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, readFile, rm, unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {buildIndex} from '../index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const workerPath = join(here, '..', 'worker.mjs');

const CART_HEADER = [
    '#pragma once',
    '',
    'class UCart',
    '{',
    'public:',
    '\tvoid Add(int32 Amount);',
    '\tint32 Total() const;',
    '\tvoid Sync();',
    'private:',
    '\tstruct FLine',
    '\t{',
    '\t\tint32 Count;',
    '\t\tint32 Price;',
    '\t};',
    '\tstruct FTotals',
    '\t{',
    '\t\tint32 Count;',
    '\t\tint32 Sum;',
    '\t};',
    '\tFLine Line;',
    '\tFTotals Totals;',
    '\tint32 Base;',
    '};',
    ''
].join('\n');

const CART_CPP = [
    '#include "Cart.h"',
    '',
    'void UCart::Add(int32 Amount)',
    '{',
    '\tLine.Count++;',
    '\tTotals.Count++;',
    '\tint32 Existing = Total();',
    '\tBase = Existing + Amount;',
    '}',
    '',
    'int32 UCart::Total() const',
    '{',
    '\treturn Base + Line.Price;',
    '}',
    '',
    'void UCart::Sync()',
    '{',
    '\tAdd(1);',
    '}',
    ''
].join('\n');

const INVENTORY_HEADER = [
    '#pragma once',
    '',
    'class UInventory',
    '{',
    'public:',
    '\tvoid Register(int32 Id);',
    '\tint32 Count() const;',
    'private:',
    '\tint32 Last;',
    '};',
    ''
].join('\n');

const INVENTORY_CPP = [
    '#include "Inventory.h"',
    '',
    'void UInventory::Register(int32 Id)',
    '{',
    '\tLast = Id;',
    '}',
    '',
    'int32 UInventory::Count() const',
    '{',
    '\treturn Last;',
    '}',
    ''
].join('\n');

const BILLING_HEADER = [
    '#pragma once',
    '',
    'class UBilling',
    '{',
    'public:',
    '\tvoid Charge(int32 Amount);',
    'private:',
    '\tint32 Paid;',
    '};',
    ''
].join('\n');

const BILLING_CPP = [
    '#include "Billing.h"',
    '',
    'void UBilling::Charge(int32 Amount)',
    '{',
    '\tPaid = Amount;',
    '}',
    ''
].join('\n');

function cartModule(id, title = 'Cart') {
    return {
        id,
        title,
        className: 'UCart',
        component: 'src/Cart',
        groups: [['flow', 'Cart flow', 'How does the cart work?', 'Core cart operations.', 'Add Total Sync']],
        descriptions: {
            flow: {
                Add: 'Adds an amount.',
                Total: 'Returns the total.',
                Sync: 'Calls Add once.'
            }
        },
        sections: {},
        baseline: {},
        inherited: [],
        receivers: ['Cart']
    };
}

function inventoryModule(id, title = 'Inventory') {
    return {
        id,
        title,
        className: 'UInventory',
        component: 'src/Inventory',
        groups: [['flow', 'Inventory flow', 'How are items tracked?', 'Inventory basics.', 'Register Count']],
        descriptions: {flow: {Register: 'Stores an id.', Count: 'Reads the stored id.'}},
        sections: {},
        baseline: {},
        inherited: [],
        receivers: []
    };
}

function billingModule(id, title = 'Billing') {
    return {
        id,
        title,
        className: 'UBilling',
        component: 'src/Billing',
        groups: [['flow', 'Billing flow', 'How is billing handled?', 'Billing basics.', 'Charge']],
        descriptions: {flow: {Charge: 'Records the amount.'}},
        sections: {},
        baseline: {},
        inherited: [],
        receivers: []
    };
}

const moduleText = module => JSON.stringify(module, null, 2) + '\n';

async function writeFileAt(root, rel, text) {
    const path = join(root, rel);
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path, text, 'utf8');
}

class WorkerClient {
    constructor(root) {
        this.child = spawn(process.execPath, [workerPath, root], {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
        });
        this.messages = [];
        this.waiters = [];
        this.buffer = '';
        this.stderr = '';
        this.exited = false;
        this.exitPromise = new Promise(resolve => {
            this.child.once('exit', (code, signal) => {
                this.exited = true;
                this.failWaiters(`Worker exited before expected output (code=${code}, signal=${signal}); stderr=${this.stderr}`);
                resolve();
            });
            this.child.once('error', error => {
                this.exited = true;
                this.stderr += `\nspawn error: ${error.message}`;
                this.failWaiters(`Worker failed to start: ${error.message}`);
            });
        });
        this.child.stdout.setEncoding('utf8');
        this.child.stdout.on('data', chunk => {
            this.buffer += chunk;
            let index;
            while ((index = this.buffer.indexOf('\n')) !== -1) {
                const text = this.buffer.slice(0, index).replace(/\r$/, '').trim();
                this.buffer = this.buffer.slice(index + 1);
                if (!text) continue;
                let message;
                try {
                    message = JSON.parse(text);
                } catch {
                    this.stderr += `\nnon-JSON stdout: ${text}`;
                    continue;
                }
                this.messages.push(message);
                for (const waiter of [...this.waiters]) {
                    if (waiter.predicate(message)) {
                        this.waiters.splice(this.waiters.indexOf(waiter), 1);
                        clearTimeout(waiter.timer);
                        waiter.resolve(message);
                    }
                }
            }
        });
        this.child.stderr.setEncoding('utf8');
        this.child.stderr.on('data', chunk => {
            this.stderr += chunk;
        });
    }

    failWaiters(reason) {
        for (const waiter of this.waiters.splice(0)) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error(reason));
        }
    }

    waitFor(predicate, timeout = 10000) {
        if (this.exited) return Promise.reject(new Error(`Worker already exited; stderr=${this.stderr}`));
        return new Promise((resolve, reject) => {
            const waiter = {predicate, resolve, reject, timer: null};
            waiter.timer = setTimeout(() => {
                const index = this.waiters.indexOf(waiter);
                if (index !== -1) this.waiters.splice(index, 1);
                reject(new Error(`Timed out after ${timeout}ms waiting for worker output; stderr=${this.stderr}`));
            }, timeout);
            this.waiters.push(waiter);
        });
    }

    send(message) {
        this.child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    async close() {
        if (this.exited || this.child.exitCode !== null) return;
        try {
            this.child.stdin.end();
        } catch {}
        try {
            this.child.kill();
        } catch {}
        const killer = setTimeout(() => {
            try {
                this.child.kill('SIGKILL');
            } catch {}
        }, 1500);
        await Promise.race([this.exitPromise, new Promise(resolve => setTimeout(resolve, 3000))]);
        clearTimeout(killer);
    }
}

async function workspace(t, files) {
    const root = await mkdtemp(join(tmpdir(), 'feature-atlas-test-'));
    const clients = [];
    t.after(async () => {
        for (const client of clients) await client.close();
        await rm(root, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
    });
    for (const [rel, text] of Object.entries(files)) await writeFileAt(root, rel, text);
    return {
        root,
        worker() {
            const client = new WorkerClient(root);
            clients.push(client);
            return client;
        }
    };
}

function lineOf(text, snippet, occurrence = 0) {
    const lines = text.split(/\r?\n/);
    let seen = 0;
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim() === snippet) {
            if (seen === occurrence) return i + 1;
            seen++;
        }
    }
    throw new Error(`fixture line not found: ${snippet}`);
}

async function assertRealAnchor(root, at, expectedPath) {
    assert.ok(at && typeof at === 'object', 'anchor object exists');
    const normalized = String(at.path).replaceAll('\\', '/');
    if (expectedPath) assert.equal(normalized, expectedPath);
    const content = await readFile(join(root, normalized), 'utf8');
    const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
    assert.ok(at.line >= 1 && at.line <= lines.length, `line ${at.line} inside ${normalized}`);
    assert.equal(at.text, lines[at.line - 1].trim());
    assert.equal(String(at.file).replaceAll('\\', '/'), normalized.split('/').pop());
}

function baselineOf(data) {
    const baseline = {};
    for (const method of data.methods) {
        assert.equal(typeof method.fingerprint, 'string');
        baseline[method.name] = method.fingerprint;
    }
    return baseline;
}

function comparable(data) {
    const {stats, methods, ...rest} = data;
    const normalized = {
        ...rest,
        methods: methods.map(method => {
            const {delta, ...methodRest} = method;
            return {
                ...methodRest,
                external: [...(methodRest.external ?? [])].sort((a, b) =>
                    `${a.path}:${a.line}:${a.text}`.localeCompare(`${b.path}:${b.line}:${b.text}`))
            };
        })
    };
    return JSON.parse(JSON.stringify(normalized, (key, value) =>
        key === 'id' && typeof value === 'number' ? undefined : value));
}

test('buildIndex reports method calls, field uses and real source anchors', async t => {
    const ws = await workspace(t, {'src/Cart.h': CART_HEADER, 'src/Cart.cpp': CART_CPP});
    const result = buildIndex(ws.root, {}, null, {}, cartModule('cart'));
    const {data} = result;
    assert.equal(typeof result.version, 'string');
    assert.ok(result.version.length > 0);

    const methods = new Map(data.methods.map(m => [m.name, m]));
    assert.deepEqual([...methods.keys()].sort(), ['Add', 'Sync', 'Total']);
    const fields = new Map(data.fields.map(f => [f.name, f]));
    for (const name of ['Line.Count', 'Line.Price', 'Totals.Count', 'Totals.Sum', 'Base']) {
        assert.ok(fields.has(name), `field ${name} exists`);
    }

    const add = methods.get('Add');
    const total = methods.get('Total');
    const sync = methods.get('Sync');

    assert.equal(add.at.path, 'src/Cart.cpp');
    assert.equal(add.at.file, 'Cart.cpp');
    assert.equal(add.at.line, lineOf(CART_CPP, 'void UCart::Add(int32 Amount)'));
    assert.equal(add.at.text, 'void UCart::Add(int32 Amount)');
    await assertRealAnchor(ws.root, add.at, 'src/Cart.cpp');
    assert.equal(add.header.path, 'src/Cart.h');
    assert.equal(add.header.line, lineOf(CART_HEADER, 'void Add(int32 Amount);'));
    await assertRealAnchor(ws.root, add.header, 'src/Cart.h');

    const addCallsTotal = add.calls.find(c => c.name === 'Total');
    assert.ok(addCallsTotal, 'Add calls Total');
    assert.equal(addCallsTotal.at.line, lineOf(CART_CPP, 'int32 Existing = Total();'));
    await assertRealAnchor(ws.root, addCallsTotal.at, 'src/Cart.cpp');

    const syncCallsAdd = sync.calls.find(c => c.name === 'Add');
    assert.ok(syncCallsAdd, 'Sync calls Add');
    assert.equal(syncCallsAdd.at.line, lineOf(CART_CPP, 'Add(1);'));
    await assertRealAnchor(ws.root, syncCallsAdd.at, 'src/Cart.cpp');
    assert.deepEqual(total.refs.map(r => r.name).sort(), ['Add']);
    assert.deepEqual(add.refs.map(r => r.name).sort(), ['Sync']);

    const addLineCount = add.state.find(s => s.name === 'Line.Count');
    assert.ok(addLineCount && addLineCount.write === true);
    assert.equal(addLineCount.at.line, lineOf(CART_CPP, 'Line.Count++;'));
    await assertRealAnchor(ws.root, addLineCount.at, 'src/Cart.cpp');
    const addBase = add.state.find(s => s.name === 'Base' && s.write);
    assert.ok(addBase, 'Add writes Base');
    assert.equal(addBase.at.text, 'Base = Existing + Amount;');
    assert.equal(addBase.at.line, lineOf(CART_CPP, 'Base = Existing + Amount;'));

    const totalPrice = total.state.find(s => s.name === 'Line.Price');
    assert.ok(totalPrice && totalPrice.write === false);
    assert.equal(totalPrice.at.line, lineOf(CART_CPP, 'return Base + Line.Price;'));
    await assertRealAnchor(ws.root, totalPrice.at, 'src/Cart.cpp');

    const lineCountUses = fields.get('Line.Count').uses;
    assert.deepEqual(lineCountUses.map(u => u.name), ['Add']);
    assert.equal(lineCountUses[0].write, true);
    assert.equal(lineCountUses[0].at.line, lineOf(CART_CPP, 'Line.Count++;'));
    const baseUses = fields.get('Base').uses;
    assert.ok(baseUses.some(u => u.name === 'Add' && u.write === true));
    assert.ok(baseUses.some(u => u.name === 'Total' && u.write === false));

    assert.deepEqual(data.groups[0].route, ['Add', 'Total', 'Sync']);
    assert.ok(Array.isArray(data.warnings));
});

test('incremental build after single-function edit matches a full build', async t => {
    const ws = await workspace(t, {'src/Cart.h': CART_HEADER, 'src/Cart.cpp': CART_CPP});
    const config = cartModule('cart');
    const cache = {};
    const first = buildIndex(ws.root, cache, null, {}, config);
    const baseline = baselineOf(first.data);
    const changedCpp = CART_CPP.replace('Base = Existing + Amount;', 'Base = Existing + Amount + 1;');
    await writeFileAt(ws.root, 'src/Cart.cpp', changedCpp);

    const incremental = buildIndex(ws.root, cache, new Set(['src/Cart.cpp']), baseline, config);
    const full = buildIndex(ws.root, {}, null, baseline, config);
    assert.deepEqual(comparable(incremental.data), comparable(full.data));

    const stats = incremental.data.stats;
    assert.deepEqual([...stats.changed], ['Add']);
    assert.deepEqual([...stats.shifted], []);
    assert.equal(stats.parsed, 1);
    assert.equal(stats.reused, 2);

    const incMethods = new Map(incremental.data.methods.map(m => [m.name, m]));
    const firstMethods = new Map(first.data.methods.map(m => [m.name, m]));
    assert.equal(incMethods.get('Add').stale, true);
    assert.equal(incMethods.get('Total').stale, false);
    assert.equal(incMethods.get('Sync').stale, false);
    assert.notEqual(incMethods.get('Add').hash, firstMethods.get('Add').hash);
    assert.equal(incMethods.get('Total').hash, firstMethods.get('Total').hash);
    assert.equal(incMethods.get('Sync').hash, firstMethods.get('Sync').hash);
    assert.equal(incMethods.get('Add').at.line, lineOf(changedCpp, 'void UCart::Add(int32 Amount)'));
    await assertRealAnchor(ws.root, incMethods.get('Add').at, 'src/Cart.cpp');
    const writeAnchor = incMethods.get('Add').state.find(s => s.name === 'Base' && s.write).at;
    assert.equal(writeAnchor.text, 'Base = Existing + Amount + 1;');
    assert.equal(writeAnchor.line, lineOf(changedCpp, 'Base = Existing + Amount + 1;'));
    await assertRealAnchor(ws.root, writeAnchor, 'src/Cart.cpp');
});

test('shifted function bodies reuse cached analysis and refresh anchors', async t => {
    const ws = await workspace(t, {'src/Cart.h': CART_HEADER, 'src/Cart.cpp': CART_CPP});
    const config = cartModule('cart');
    const cache = {};
    const first = buildIndex(ws.root, cache, null, {}, config);
    const baseline = baselineOf(first.data);
    const firstMethods = new Map(first.data.methods.map(m => [m.name, m]));
    const shift = 3;
    const shiftedCpp = `${'// shifted\n'.repeat(shift)}${CART_CPP}`;
    await writeFileAt(ws.root, 'src/Cart.cpp', shiftedCpp);

    const incremental = buildIndex(ws.root, cache, new Set(['src/Cart.cpp']), baseline, config);
    const full = buildIndex(ws.root, {}, null, baseline, config);
    assert.deepEqual(comparable(incremental.data), comparable(full.data));

    const stats = incremental.data.stats;
    assert.deepEqual([...stats.changed], []);
    assert.deepEqual([...stats.shifted].sort(), ['Add', 'Sync', 'Total']);
    assert.equal(stats.parsed, 0);
    assert.equal(stats.reused, 3);

    for (const method of incremental.data.methods) {
        assert.equal(method.at.line, firstMethods.get(method.name).at.line + shift);
        assert.equal(method.stale, false);
        await assertRealAnchor(ws.root, method.at, 'src/Cart.cpp');
    }
    const add = incremental.data.methods.find(m => m.name === 'Add');
    const oldCall = firstMethods.get('Add').calls.find(c => c.name === 'Total');
    const newCall = add.calls.find(c => c.name === 'Total');
    assert.equal(newCall.at.line, oldCall.at.line + shift);
    await assertRealAnchor(ws.root, newCall.at, 'src/Cart.cpp');

    const repeat = buildIndex(ws.root, cache, new Set(), baseline, config);
    assert.deepEqual(comparable(repeat.data), comparable(incremental.data));
    assert.equal(repeat.data.stats.parsed, 0);
    assert.equal(repeat.data.stats.reused, 3);
    assert.deepEqual([...repeat.data.stats.shifted], []);
});

test('duplicate field names in nested structs resolve to distinct anchors and uses', async t => {
    const ws = await workspace(t, {'src/Cart.h': CART_HEADER, 'src/Cart.cpp': CART_CPP});
    const data = buildIndex(ws.root, {}, null, {}, cartModule('cart')).data;
    const fields = new Map(data.fields.map(f => [f.name, f]));
    const lineCount = fields.get('Line.Count');
    const totalsCount = fields.get('Totals.Count');
    assert.ok(lineCount && totalsCount);
    assert.notEqual(lineCount.at.line, totalsCount.at.line);

    const headerLines = CART_HEADER.split('\n');
    const structLines = headerLines
        .map((line, index) => line.trim() === 'struct FLine' || line.trim() === 'struct FTotals' ? index : -1)
        .filter(index => index >= 0);
    assert.equal(structLines.length, 2);
    assert.equal(lineCount.at.line, lineOf(CART_HEADER, 'int32 Count;', 0));
    assert.equal(totalsCount.at.line, lineOf(CART_HEADER, 'int32 Count;', 1));
    assert.ok(lineCount.at.line > structLines[0] + 1 && lineCount.at.line < structLines[1]);
    assert.ok(totalsCount.at.line > structLines[1] + 1);
    await assertRealAnchor(ws.root, lineCount.at, 'src/Cart.h');
    await assertRealAnchor(ws.root, totalsCount.at, 'src/Cart.h');

    assert.deepEqual(
        lineCount.uses.map(u => [u.name, u.write, u.at.line]),
        [['Add', true, lineOf(CART_CPP, 'Line.Count++;')]]
    );
    assert.deepEqual(
        totalsCount.uses.map(u => [u.name, u.write, u.at.line]),
        [['Add', true, lineOf(CART_CPP, 'Totals.Count++;')]]
    );
    assert.notEqual(lineCount.uses[0].at.line, totalsCount.uses[0].at.line);

    const add = data.methods.find(m => m.name === 'Add');
    const lineState = add.state.find(s => s.name === 'Line.Count');
    const totalsState = add.state.find(s => s.name === 'Totals.Count');
    assert.equal(add.state.filter(s => s.name === 'Line.Count').length, 1);
    assert.equal(add.state.filter(s => s.name === 'Totals.Count').length, 1);
    assert.equal(lineState.at.line, lineOf(CART_CPP, 'Line.Count++;'));
    assert.equal(totalsState.at.line, lineOf(CART_CPP, 'Totals.Count++;'));
    await assertRealAnchor(ws.root, lineState.at, 'src/Cart.cpp');
    await assertRealAnchor(ws.root, totalsState.at, 'src/Cart.cpp');
});

test('external receiver calls refresh across dirty files and deletions', async t => {
    const shop = [
        '#include "Cart.h"',
        '',
        'void Shop::Visit(UCart* Cart)',
        '{',
        '\tOther->Add(9);',
        '\tCart->Add(2);',
        '\tCart->Sync();',
        '}',
        ''
    ].join('\n');
    const ws = await workspace(t, {
        'src/Cart.h': CART_HEADER,
        'src/Cart.cpp': CART_CPP,
        'src/Shop.cpp': shop
    });
    const config = cartModule('cart');
    const cache = {};
    const first = buildIndex(ws.root, cache, null, {}, config);
    let methods = new Map(first.data.methods.map(m => [m.name, m]));

    const addExternal = methods.get('Add').external;
    assert.equal(addExternal.length, 1);
    assert.equal(addExternal[0].path, 'src/Shop.cpp');
    assert.equal(addExternal[0].text, 'Cart->Add(2);');
    assert.equal(addExternal[0].line, lineOf(shop, 'Cart->Add(2);'));
    await assertRealAnchor(ws.root, addExternal[0], 'src/Shop.cpp');
    assert.equal(methods.get('Sync').external.length, 1);
    assert.equal(methods.get('Sync').external[0].line, lineOf(shop, 'Cart->Sync();'));
    assert.equal(methods.get('Total').external.length, 0);

    const extra = [
        '#include "Cart.h"',
        '',
        'void Extra::Touch(UCart* Cart)',
        '{',
        '\tCart->Total();',
        '}',
        ''
    ].join('\n');
    await writeFileAt(ws.root, 'src/Extra.cpp', extra);
    const added = buildIndex(ws.root, cache, new Set(['src/Extra.cpp']), {}, config);
    assert.deepEqual(comparable(added.data), comparable(buildIndex(ws.root, {}, null, {}, config).data));
    methods = new Map(added.data.methods.map(m => [m.name, m]));
    assert.equal(methods.get('Add').external.length, 1);
    assert.deepEqual(methods.get('Total').external.map(e => e.path), ['src/Extra.cpp']);
    assert.equal(methods.get('Total').external[0].line, lineOf(extra, 'Cart->Total();'));
    await assertRealAnchor(ws.root, methods.get('Total').external[0], 'src/Extra.cpp');

    const editedShop = [
        '#include "Cart.h"',
        '',
        'void Shop::Visit(UCart* Cart)',
        '{',
        '\tCart->Total();',
        '',
        '\tCart->Sync();',
        '}',
        ''
    ].join('\n');
    await writeFileAt(ws.root, 'src/Shop.cpp', editedShop);
    const edited = buildIndex(ws.root, cache, new Set(['src/Shop.cpp']), {}, config);
    assert.deepEqual(comparable(edited.data), comparable(buildIndex(ws.root, {}, null, {}, config).data));
    methods = new Map(edited.data.methods.map(m => [m.name, m]));
    assert.equal(methods.get('Add').external.length, 0);
    assert.deepEqual(methods.get('Total').external.map(e => e.path).sort(), ['src/Extra.cpp', 'src/Shop.cpp']);
    const shopTotal = methods.get('Total').external.find(e => e.path === 'src/Shop.cpp');
    assert.equal(shopTotal.line, lineOf(editedShop, 'Cart->Total();'));
    await assertRealAnchor(ws.root, shopTotal, 'src/Shop.cpp');
    assert.equal(methods.get('Sync').external[0].line, lineOf(editedShop, 'Cart->Sync();'));

    await unlink(join(ws.root, 'src/Extra.cpp'));
    const removed = buildIndex(ws.root, cache, new Set(['src/Extra.cpp']), {}, config);
    assert.deepEqual(comparable(removed.data), comparable(buildIndex(ws.root, {}, null, {}, config).data));
    methods = new Map(removed.data.methods.map(m => [m.name, m]));
    assert.deepEqual(methods.get('Total').external.map(e => e.path), ['src/Shop.cpp']);
});

test('worker discovers modules, switches selection and tracks additions and removals', {timeout: 45000}, async t => {
    const ws = await workspace(t, {
        'src/Cart.h': CART_HEADER,
        'src/Cart.cpp': CART_CPP,
        'src/Inventory.h': INVENTORY_HEADER,
        'src/Inventory.cpp': INVENTORY_CPP,
        'src/Billing.h': BILLING_HEADER,
        'src/Billing.cpp': BILLING_CPP,
        '.feature-atlas/modules/beta.json': moduleText(inventoryModule('beta')),
        '.feature-atlas/modules/alpha.json': moduleText(cartModule('alpha'))
    });
    const client = ws.worker();
    const initial = await client.waitFor(m => !m.error && m.moduleId === 'alpha' && Array.isArray(m.methods));
    assert.deepEqual(initial.modules.map(m => m.id).sort(), ['alpha', 'beta']);
    assert.deepEqual(initial.methods.map(m => m.name).sort(), ['Add', 'Sync', 'Total']);
    const initialAdd = initial.methods.find(m => m.name === 'Add');
    assert.equal(initialAdd.at.path, 'src/Cart.cpp');
    assert.equal(initialAdd.at.line, lineOf(CART_CPP, 'void UCart::Add(int32 Amount)'));
    await assertRealAnchor(ws.root, initialAdd.at, 'src/Cart.cpp');

    client.send({select: 'beta'});
    const beta = await client.waitFor(m => !m.error && m.moduleId === 'beta' && Array.isArray(m.methods));
    assert.deepEqual(beta.methods.map(m => m.name).sort(), ['Count', 'Register']);
    const register = beta.methods.find(m => m.name === 'Register');
    assert.equal(register.at.path, 'src/Inventory.cpp');
    assert.equal(register.at.line, lineOf(INVENTORY_CPP, 'void UInventory::Register(int32 Id)'));
    await assertRealAnchor(ws.root, register.at, 'src/Inventory.cpp');

    await writeFileAt(ws.root, '.feature-atlas/modules/gamma.json', moduleText(billingModule('gamma')));
    const withGamma = await client.waitFor(m =>
        !m.error && Array.isArray(m.modules) && m.modules.some(x => x.id === 'gamma') && m.moduleId === 'beta');
    assert.deepEqual(withGamma.modules.map(m => m.id).sort(), ['alpha', 'beta', 'gamma']);
    assert.ok(withGamma.methods.some(m => m.name === 'Register'));

    client.send({select: 'gamma'});
    const gamma = await client.waitFor(m => !m.error && m.moduleId === 'gamma' && Array.isArray(m.methods));
    assert.deepEqual(gamma.methods.map(m => m.name), ['Charge']);
    const charge = gamma.methods[0];
    assert.equal(charge.at.path, 'src/Billing.cpp');
    assert.equal(charge.at.line, lineOf(BILLING_CPP, 'void UBilling::Charge(int32 Amount)'));
    await assertRealAnchor(ws.root, charge.at, 'src/Billing.cpp');

    await unlink(join(ws.root, '.feature-atlas/modules/beta.json'));
    const withoutBeta = await client.waitFor(m =>
        !m.error && Array.isArray(m.modules) && !m.modules.some(x => x.id === 'beta') &&
        m.moduleId === 'gamma' && Array.isArray(m.methods));
    assert.deepEqual(withoutBeta.modules.map(m => m.id).sort(), ['alpha', 'gamma']);
    assert.deepEqual(withoutBeta.methods.map(m => m.name), ['Charge']);

    client.send({select: 'alpha'});
    const alphaAgain = await client.waitFor(m => !m.error && m.moduleId === 'alpha' && Array.isArray(m.methods));
    assert.deepEqual(alphaAgain.methods.map(m => m.name).sort(), ['Add', 'Sync', 'Total']);

    await unlink(join(ws.root, '.feature-atlas/modules/gamma.json'));
    const withoutGamma = await client.waitFor(m =>
        !m.error && Array.isArray(m.modules) && !m.modules.some(x => x.id === 'gamma') &&
        m.moduleId === 'alpha' && Array.isArray(m.methods));
    assert.deepEqual(withoutGamma.modules.map(m => m.id), ['alpha']);
});

test('worker isolates invalid modules and recovers after errors', {timeout: 45000}, async t => {
    const ws = await workspace(t, {
        'src/Cart.h': CART_HEADER,
        'src/Cart.cpp': CART_CPP,
        'src/Inventory.h': INVENTORY_HEADER,
        'src/Inventory.cpp': INVENTORY_CPP,
        '.feature-atlas/modules/alpha.json': moduleText(cartModule('alpha')),
        '.feature-atlas/modules/broken.json': '{"id": "broken",',
        '.feature-atlas/modules/escape.json': moduleText({
            id: 'escape',
            title: 'Escape',
            className: 'UCart',
            component: '../outside',
            groups: [['flow', 'Escape flow', 'Does it escape?', 'Invalid component.', 'Add']],
            descriptions: {flow: {Add: 'Adds an amount.'}},
            sections: {},
            baseline: {},
            inherited: [],
            receivers: []
        })
    });
    const client = ws.worker();
    const initial = await client.waitFor(m => !m.error && m.moduleId === 'alpha' && Array.isArray(m.methods));
    assert.deepEqual(initial.modules.map(m => m.id), ['alpha']);
    assert.deepEqual(initial.methods.map(m => m.name).sort(), ['Add', 'Sync', 'Total']);
    assert.ok(!client.messages.some(m =>
        Array.isArray(m.modules) && m.modules.some(x => x.id === 'escape')));

    await writeFileAt(ws.root, '.feature-atlas/modules/broken.json', moduleText(inventoryModule('broken', 'Broken')));
    const repaired = await client.waitFor(m =>
        !m.error && Array.isArray(m.modules) && m.modules.some(x => x.id === 'broken') && m.moduleId === 'alpha');
    assert.deepEqual(repaired.modules.map(m => m.id).sort(), ['alpha', 'broken']);
    assert.ok(repaired.methods.some(m => m.name === 'Add'));

    client.send({select: 'broken'});
    const brokenData = await client.waitFor(m => !m.error && m.moduleId === 'broken' && Array.isArray(m.methods));
    assert.deepEqual(brokenData.methods.map(m => m.name).sort(), ['Count', 'Register']);

    await writeFileAt(ws.root, '.feature-atlas/modules/broken.json', '{"id": "broken",');
    const failure = await client.waitFor(m => typeof m.error === 'string' && m.error.length > 0);
    assert.ok(Array.isArray(failure.modules));
    assert.deepEqual(failure.modules.map(m => m.id), ['alpha']);

    client.send({select: 'alpha'});
    const recoveredBySelect = await client.waitFor(m => !m.error && m.moduleId === 'alpha' && Array.isArray(m.methods));
    assert.deepEqual(recoveredBySelect.methods.map(m => m.name).sort(), ['Add', 'Sync', 'Total']);

    await writeFileAt(ws.root, '.feature-atlas/modules/broken.json', moduleText(inventoryModule('broken', 'Broken')));
    client.send({select: 'broken'});
    const recoveredModule = await client.waitFor(m => !m.error && m.moduleId === 'broken' && Array.isArray(m.methods));
    assert.deepEqual(recoveredModule.methods.map(m => m.name).sort(), ['Count', 'Register']);

    const ghost = {
        id: 'ghost',
        title: 'Ghost',
        className: 'UGhost',
        component: 'src/Cart',
        groups: [['flow', 'Ghost flow', 'What does the ghost do?', 'Missing class.', 'Add']],
        descriptions: {flow: {Add: 'Adds an amount.'}},
        sections: {},
        baseline: {},
        inherited: [],
        receivers: []
    };
    await writeFileAt(ws.root, '.feature-atlas/modules/ghost.json', moduleText(ghost));
    const withGhost = await client.waitFor(m =>
        !m.error && Array.isArray(m.modules) && m.modules.some(x => x.id === 'ghost') && m.moduleId === 'broken');
    assert.ok(withGhost.modules.some(x => x.id === 'alpha'));

    client.send({select: 'ghost'});
    const ghostFailure = await client.waitFor(m => typeof m.error === 'string' && m.error.length > 0);
    assert.ok(Array.isArray(ghostFailure.modules));
    assert.ok(ghostFailure.modules.some(x => x.id === 'alpha'));

    client.send({select: 'alpha'});
    const alphaAfterGhost = await client.waitFor(m => !m.error && m.moduleId === 'alpha' && Array.isArray(m.methods));
    assert.deepEqual(alphaAfterGhost.methods.map(m => m.name).sort(), ['Add', 'Sync', 'Total']);

    const fixedGhost = inventoryModule('ghost', 'Ghost Fixed');
    await writeFileAt(ws.root, '.feature-atlas/modules/ghost.json', moduleText(fixedGhost));
    client.send({select: 'ghost'});
    const fixedGhostData = await client.waitFor(m => !m.error && m.moduleId === 'ghost' && Array.isArray(m.methods));
    assert.deepEqual(fixedGhostData.methods.map(m => m.name).sort(), ['Count', 'Register']);
});
