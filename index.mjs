import {readFileSync, readdirSync, existsSync, lstatSync, realpathSync} from 'node:fs';
import {join, basename, resolve, relative, isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';

export const source = process.cwd();
export const digest = text => createHash('sha256').update(text).digest('hex');
const strip = text => text.replace(/\/\*[^]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, m => m.replace(/[^\n]/g, ' '));
const split = text => text.replace(/^\uFEFF/, '').split(/\r?\n/);
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Directories never scanned for external call candidates.
const skipDirs = new Set(['.git', '.idea', '.feature-atlas', 'node_modules', 'build', 'dist',
    'binaries', 'intermediate', 'saved', '.vs', 'out', 'obj', 'deriveddatacache', '.cache']);

// Module config comes from project files; validate against a whitelist before building regexes or paths.
function readConfig(config) {
    if (!plainObject(config)) throw Error('Missing module configuration');
    const {className, component} = config;
    if (typeof className !== 'string' || !identifier.test(className)) throw Error('Invalid className');
    if (typeof component !== 'string' || !component ||
        component.split('/').some(part => !/^[A-Za-z0-9_](?:[A-Za-z0-9_ .-]*[A-Za-z0-9_-])?$/.test(part) || part.endsWith('.'))) {
        throw Error('Invalid component');
    }
    const groups = config.groups === undefined ? [] : config.groups;
    if (!Array.isArray(groups) || groups.some(g => !Array.isArray(g) || g.length !== 5 || g.some(v => typeof v !== 'string'))) {
        throw Error('Invalid groups');
    }
    const descriptions = config.descriptions === undefined ? {} : config.descriptions;
    if (!plainObject(descriptions) ||
        Object.values(descriptions).some(notes => !plainObject(notes) || Object.values(notes).some(note => typeof note !== 'string'))) {
        throw Error('Invalid descriptions');
    }
    const sections = config.sections === undefined ? {} : config.sections;
    if (!plainObject(sections) || Object.values(sections).some(entries =>
        !Array.isArray(entries) || entries.some(e => !Array.isArray(e) || e.length !== 3 || e.some(v => typeof v !== 'string')))) {
        throw Error('Invalid sections');
    }
    const inherited = config.inherited === undefined ? [] : config.inherited;
    if (!Array.isArray(inherited) || inherited.some(s => typeof s !== 'string' || !s)) throw Error('Invalid inherited');
    const receivers = config.receivers === undefined ? [] : config.receivers;
    if (!Array.isArray(receivers) || receivers.some(s => typeof s !== 'string' || !s)) throw Error('Invalid receivers');
    const helpers = config.helpers === undefined ? [] : config.helpers;
    if (!Array.isArray(helpers) || helpers.some(name => typeof name !== 'string' || !identifier.test(name))) throw Error('Invalid helpers');
    const prefixes = config.fieldPrefixes === undefined ? {} : config.fieldPrefixes;
    if (!plainObject(prefixes)) throw Error('Invalid fieldPrefixes');
    for (const key of ['before', 'nested']) {
        if (prefixes[key] !== undefined && typeof prefixes[key] !== 'string') throw Error('Invalid fieldPrefixes');
    }
    const before = prefixes.before ?? '';
    const nested = prefixes.nested ?? '';
    const symbols = Object.entries(descriptions).flatMap(([group, notes]) =>
        Object.entries(notes).map(([name, note]) => ({name, note, group})));
    return {
        className, component, groups, descriptions, sections, inherited,
        receivers: receivers.map(s => s.toLowerCase()), helpers, before, nested, symbols
    };
}

function locateEnd(lines, start) {
    let depth = 0, opened = false;
    for (let i = start; i < lines.length; i++) {
        for (const c of lines[i]) {
            if (c === '{') {
                opened = true;
                depth++;
            }
            if (c === '}' && --depth === 0) return i;
            if (!opened && c === ';') return -1;
        }
    }
    return -1;
}

// Match a class definition rather than a forward declaration: the body must contain braces.
// Returns the start and end line of the class body.
export function findClass(className, code) {
    const re = new RegExp('(?:^|[^<\\w])class\\s+(?:[A-Za-z0-9_]+_API\\s+)?' + escapeRe(className) + '\\b');
    for (let i = 0; i < code.length; i++) {
        if (!re.test(code[i])) continue;
        const end = locateEnd(code, i);
        if (end >= 0) return {line: i, end};
    }
    return null;
}

function blocks(name, lines, start, end, warnings, sections) {
    const list = [];
    let cursor = start;
    for (const [group, title, anchor] of sections[name] ?? []) {
        while (cursor <= end && !(anchor.startsWith('\t') ? lines[cursor] : lines[cursor].trimStart()).startsWith(anchor)) cursor++;
        if (cursor > end) {
            warnings.push(name + ' section needs update · ' + title);
            return [];
        }
        list.push({title, group, line: ++cursor});
    }
    return list;
}

// Handles common C++ class declaration styles; not a general C++ parser.
export function buildIndex(root = source, cache = {}, dirty = null, baseline = {}, config) {
    const {className, component, groups, sections, inherited, receivers, helpers, before, nested, symbols} = readConfig(config);
    const fingerprints = plainObject(baseline) ? baseline : {};
    const base = resolve(root);
    const realRoot = existsSync(base) ? realpathSync(base) : base;
    const touched = dirty ? new Set(dirty) : null;
    const cpp = component + '.cpp', header = component + '.h';
    const targets = [], warnings = [];
    const stats = {scanned: 0, reused: 0, parsed: 0, external: 0, shifted: [], changed: [], affected: [], removed: [], fields: []};
    const affected = new Set();
    const local = new Map();
    const previous = cache.local ?? new Map();
    const files = cache.files ?? new Map();

    // Load a project file; reject paths that escape the project root, including through symlinks or junctions.
    function load(path, required = false) {
        if (touched && !touched.has(path) && files.has(path)) return files.get(path);
        const full = resolve(base, path);
        const rel = relative(base, full);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
            if (required) throw Error('Source path escapes project root · ' + path);
            return null;
        }
        let real;
        try {
            real = realpathSync(full);
        } catch {
            if (required) throw Error('Source file not found · ' + path);
            return null;
        }
        const realRel = relative(realRoot, real);
        if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
            if (required) throw Error('Source path escapes project root · ' + path);
            return null;
        }
        const text = readFileSync(full, 'utf8');
        const data = {path, hash: digest(text), raw: split(text), code: split(strip(text))};
        if (path === cpp || path === header) files.set(path, data);
        return data;
    }

    function link(file, line) {
        const id = targets.push({path: file.path, line, hash: file.hash}) - 1;
        return {id, line, path: file.path, file: basename(file.path), text: file.raw[line - 1].trim()};
    }

    const c = load(cpp, true), h = load(header, true);
    const methods = [], fields = [], types = [];
    const cls = findClass(className, h.code);
    if (!cls) throw Error('Class declaration not found · ' + className);
    const {line: firstClass, end: classEnd} = cls;
    // Brace depth per line lets header scanning ignore inline function bodies and nested blocks.
    const depths = new Array(h.code.length).fill(0);
    {
        let depth = 0;
        for (let i = 0; i < h.code.length; i++) {
            depths[i] = depth;
            for (const ch of h.code[i]) {
                if (ch === '{') depth++;
                else if (ch === '}') depth = Math.max(0, depth - 1);
            }
        }
    }
    const memberDepth = depths[firstClass] + 1;
    // A single-instance nested struct at class depth gets its fields qualified by the instance name.
    const nestedStructs = [];
    for (let i = firstClass + 1; i < classEnd; i++) {
        if (depths[i] !== memberDepth) continue;
        const m = h.code[i].trim().match(/^(?:struct|class)\s+(\w+)\b/);
        if (!m) continue;
        const end = locateEnd(h.code, i);
        if (end < 0) continue;
        nestedStructs.push({name: m[1], start: i, end, prefix: ''});
        i = end;
    }
    for (const s of nestedStructs) {
        const instances = [];
        for (let j = firstClass + 1; j < classEnd; j++) {
            if (depths[j] !== memberDepth) continue;
            if (nestedStructs.some(range => j >= range.start && j <= range.end)) continue;
            const d = h.code[j].trim().match(/^([A-Za-z_]\w*)\s+(\w+)\s*;\s*$/);
            if (d && d[1] === s.name) instances.push(d[2]);
        }
        if (instances.length === 1) s.prefix = instances[0] + '.';
    }
    const byName = new Map(symbols.map(s => [s.name, s]));
    const fallbackGroup = groups[0]?.[0] ?? '';
    const impl = new Map();
    const implRe = new RegExp('^\\s*(?:([\\w<>&*:, ]+?) )?' + escapeRe(className) + '::(\\w+)\\(');
    for (const [i, line] of c.code.entries()) {
        const match = line.match(implRe);
        if (match && !/^(?:return|if|else|for|while|switch|do)$/.test(match[1] ?? '')) impl.set(match[2], i);
    }
    // Only locate free functions explicitly listed in config, so unrelated helpers stay out.
    for (const helper of helpers) {
        if (impl.has(helper)) continue;
        const re = new RegExp('^\\s*[\\w<>&*:, ]+\\s+' + escapeRe(helper) + '\\(');
        const i = c.code.findIndex(line => re.test(line));
        if (i >= 0) impl.set(helper, i);
    }
    const decl = new Map();
    for (let i = firstClass + 1; i < classEnd; i++) {
        if (depths[i] !== memberDepth) continue;
        const text = h.code[i].trim();
        const m = text.match(/^(?:[\w:<>,&*~]+[ \t]+)*(\w+)\s*\(/);
        if (m && !/^(UPROPERTY|UFUNCTION|GENERATED_BODY|GENERATED_UCLASS_BODY|return)$/.test(m[1]) &&
            !/^[A-Z0-9_]+$/.test(m[1])) decl.set(m[1], i);
    }
    for (const name of new Set([...impl.keys(), ...decl.keys()])) {
        const file = impl.has(name) ? c : h;
        const start = impl.get(name) ?? decl.get(name);
        const end = locateEnd(file.code, start);
        // Skip static constant definitions and pure virtual declarations that have no body.
        if (end < 0) continue;
        if (!byName.has(name)) warnings.push('Missing note · ' + name);
        const signature = impl.has(name) && decl.has(name)
            ? h.code.slice(decl.get(name), decl.get(name) + 8).join('\n').split(';')[0].trim() : '';
        const content = [signature, ...file.raw.slice(start, end + 1)];
        const hash = digest(content.join('\n'));
        const fingerprint = digest(content.map(l => l.trim()).filter(Boolean).join('\n'));
        const stale = !byName.has(name) || (fingerprints[name] !== undefined && fingerprints[name] !== fingerprint);
        const parts = blocks(name, file.code, start, end, warnings, sections);
        methods.push({
            name, hash, fingerprint, stale, group: fallbackGroup, note: 'Not documented yet', ...byName.get(name),
            at: link(file, start + 1), end: end + 1, header: decl.has(name) ? link(h, decl.get(name) + 1) : null,
            parts: parts.map((p, i) => ({...p, at: link(file, p.line), end: (parts[i + 1]?.line ?? end + 2) - 1})),
            calls: [], refs: [], external: [], state: [], override: decl.has(name) && h.code[decl.get(name)].includes('override')
        });
    }
    const lookup = new Map(methods.map(m => [m.name, m]));
    for (const {name} of symbols) if (!lookup.has(name)) warnings.push('Missing symbol · ' + name);
    const forbidden = new Set(['return', 'using', 'typedef', 'friend', 'static_assert', 'template']);
    for (const [i, line] of h.code.entries()) {
        const inClass = i > firstClass && i < classEnd;
        const beforeClass = i < firstClass && before !== '';
        if (!inClass && !beforeClass) continue;
        const owner = inClass ? nestedStructs.find(s => i > s.start && i < s.end) : null;
        if (inClass && depths[i] !== memberDepth && !(owner && depths[i] === memberDepth + 1)) continue;
        const text = line.trim();
        const kind = text.match(/^(?:enum class |struct |class |DECLARE_DELEGATE_OneParam\()(?:[A-Z0-9_]+_API\s+)?(\w+)/);
        if (kind) types.push({name: kind[1], at: link(h, i + 1)});
        const field = text.match(/^([\w<>:,*&]+)\s+(\w+)\s*(?:=[^;]*|\{\})?;\s*$/);
        if (!field || forbidden.has(field[1]) || line.includes('));')) continue;
        let note = '';
        for (let j = i - 1; j >= 0 && j > i - 12; j--) {
            if (h.raw[j].includes('*/')) {
                note = h.raw.slice(Math.max(0, j - 8), j + 1).join(' ').split('/**').pop().split('*/')[0].replace(/\s*\*\s*/g, ' ').trim();
                break;
            }
            if (h.code[j].includes(';')) break;
        }
        const prefix = i < firstClass ? before
            : owner && owner.prefix ? owner.prefix
                : inClass && depths[i] === memberDepth + 1 ? nested : '';
        fields.push({name: prefix + field[2], type: field[1], note, at: link(h, i + 1), uses: []});
    }
    for (const key of inherited) {
        fields.push({name: key, type: 'Inherited member', note: 'Shows only direct references inside this component.', uses: []});
    }
    // Cache lookup by name and line; moving a function only requires relinking. A changed symbol set forces rematching.
    const fieldSignatures = new Map(fields.map(f => [f.name, f.at?.text ?? f.type]));
    if (cache.fieldSignatures) {
        for (const key of new Set([...cache.fieldSignatures.keys(), ...fieldSignatures.keys()])) {
            if (cache.fieldSignatures.get(key) !== fieldSignatures.get(key)) stats.fields.push(key);
        }
    }
    const byField = new Map(fields.map(f => [f.name, f]));
    const schema = JSON.stringify([[...lookup.keys()].sort(), [...byField.keys()].sort()]);

    function analyze(m, file) {
        const edges = {calls: [], state: []};
        let body = false;
        for (let i = m.at.line - 1; i < m.end; i++) {
            let line = file.code[i];
            if (!body) {
                // Skip the signature up to its opening brace so same-line and single-line bodies are analyzed.
                const open = line.indexOf('{');
                if (open < 0) continue;
                body = true;
                line = line.slice(open + 1);
            }
            for (const hit of line.matchAll(/\b(\w+)\s*\(/g)) {
                const dest = lookup.get(hit[1]);
                if (!dest || dest.name === m.name || /(?:->|\.|::)\s*$/.test(line.slice(0, hit.index))) continue;
                edges.calls.push({name: dest.name, offset: i + 1 - m.at.line});
            }
            for (const f of fields) {
                const pattern = escapeRe(f.name);
                const hits = [...line.matchAll(new RegExp('(?<![.>:\\w])' + pattern + '\\b', 'g'))];
                if (!hits.length) continue;
                const write = hits.some(hit => /^(?:\s*(?:\[[^\]]*\]|(?:\.|->)\w+))*\s*(?:[+\-*/%&|^]?=(?!=)|\+\+|--|\.(?:push_back|emplace_back|emplace|erase|clear|insert|append|assign|resize|swap|pop_back|Reset|Unbind|Add|Empty|Remove|RemoveAt|AddUnique|SetNum|push|splice)\s*\()/.test(line.slice(hit.index + hit[0].length)) ||
                    /(?:\+\+|--)\s*$/.test(line.slice(0, hit.index)));
                edges.state.push({name: f.name, write, offset: i + 1 - m.at.line});
            }
        }
        return edges;
    }

    for (const m of methods) {
        const file = m.at.file.endsWith('.h') ? h : c;
        const old = previous.get(m.name);
        const same = old?.hash === m.hash;
        const reuse = same && cache.schema === schema;
        const edges = reuse ? old.edges : analyze(m, file);
        if (reuse) stats.reused++; else stats.parsed++;
        if (cache.local && !same) stats.changed.push(m.name);
        else if (same && old.line !== m.at.line) stats.shifted.push(m.name);
        const current = {hash: m.hash, line: m.at.line, edges};
        local.set(m.name, current);
        const labels = e => new Set([
            ...e.calls.map(x => 'Calls ' + x.name),
            ...e.state.map(x => (x.write ? 'Writes ' : 'Reads ') + x.name)
        ]);
        m.delta = [];
        if (old && !reuse) {
            const before = labels(old.edges), after = labels(edges);
            for (const relation of before) if (!after.has(relation)) m.delta.push('Removed ' + relation);
            for (const relation of after) if (!before.has(relation)) m.delta.push('Added ' + relation);
        }
        for (const item of edges.calls) {
            const at = link(file, m.at.line + item.offset);
            m.calls.push({name: item.name, at});
            lookup.get(item.name).refs.push({name: m.name, at});
        }
        for (const item of edges.state) {
            const at = link(file, m.at.line + item.offset);
            m.state.push({name: item.name, write: item.write, at});
            byField.get(item.name).uses.push({name: m.name, write: item.write, at});
        }
    }
    for (const name of previous.keys()) if (!local.has(name)) stats.removed.push(name);

    // Walk project files without following symlinks or junctions, skipping unrelated directories.
    function walk(dir, rel, out) {
        let entries;
        try {
            entries = readdirSync(dir, {withFileTypes: true});
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            const full = join(dir, entry.name);
            let info;
            try {
                info = lstatSync(full);
            } catch {
                continue;
            }
            if (info.isSymbolicLink()) continue;
            const child = rel ? rel + '/' + entry.name : entry.name;
            if (info.isDirectory()) {
                if (skipDirs.has(entry.name.toLowerCase()) || /^tests?$/i.test(entry.name)) continue;
                walk(full, child, out);
            } else if (info.isFile()) {
                out.push(child);
            }
        }
    }

    // External call candidates are decoupled from the current method table so header additions take effect immediately.
    const external = touched ? new Map(cache.external) : new Map();
    let paths;
    if (touched) paths = [...touched].sort();
    else {
        paths = [];
        walk(base, '', paths);
        paths.sort();
    }
    for (const path of paths) {
        if (path === cpp || path === header || !/\.(cpp|h)$/.test(path)) continue;
        if (/(?:^|\/)tests?\//i.test(path) || path.split('/').some(p => skipDirs.has(p.toLowerCase()))) continue;
        external.delete(path);
        const file = load(path);
        if (!file) continue;
        stats.scanned++;
        const hits = [];
        for (const [i, line] of file.code.entries()) {
            for (const hit of line.matchAll(/(?:->|\.)(\w+)\s*\(/g)) {
                if (!receivers.length) continue;
                const receiver = line.slice(0, hit.index).trimEnd().replace(/\(\)$/, '').toLowerCase();
                if (!receivers.some(suffix => receiver.endsWith(suffix))) continue;
                hits.push({name: hit[1], line: i + 1, text: file.raw[i].trim()});
            }
        }
        if (hits.length) external.set(path, {hash: file.hash, hits});
    }
    for (const [path, file] of external) {
        for (const hit of file.hits) {
            const m = lookup.get(hit.name);
            if (!m?.header) continue;
            const id = targets.push({path, line: hit.line, hash: file.hash}) - 1;
            m.external.push({id, path, line: hit.line, text: hit.text, file: basename(path)});
            stats.external++;
        }
    }
    for (const m of methods) {
        const current = local.get(m.name), old = previous.get(m.name);
        current.inbound = m.refs.map(r => r.name);
        current.outside = m.external.map(r => r.path + ' ' + r.text).sort();
        if (old && (JSON.stringify(old.outside) !== JSON.stringify(current.outside) ||
            JSON.stringify(old.inbound) !== JSON.stringify(current.inbound))) affected.add(m.name);
        if (stats.changed.includes(m.name)) {
            for (const n of [...current.inbound, ...(old?.inbound ?? [])]) affected.add(n);
            for (const e of [...current.edges.calls, ...(old?.edges.calls ?? [])]) affected.add(e.name);
        }
    }
    // When a writer changes, include direct users of shared state for review, including removed write sites.
    const touchedFields = new Set(stats.fields);
    for (const name of [...stats.changed, ...stats.removed]) {
        for (const graph of [previous, local]) {
            for (const use of graph.get(name)?.edges.state ?? []) if (use.write) touchedFields.add(use.name);
        }
    }
    for (const m of methods) {
        const all = [...(previous.get(m.name)?.edges.state ?? []), ...local.get(m.name).edges.state];
        if (all.some(e => touchedFields.has(e.name))) affected.add(m.name);
    }
    stats.affected = [...affected].filter(n => lookup.has(n) && !stats.changed.includes(n));
    Object.assign(cache, {local, files, external, schema, fieldSignatures});
    const sizes = [c, h].map(f => ({at: link(f, 1), lines: f.raw.length - Number(f.raw.at(-1) === '')}));
    const data = {
        groups: groups.map(([id, title, question, note, route]) => ({id, title, question, note, route: route.split(' ').filter(n => lookup.has(n))})),
        methods, fields, types, sizes, warnings, stats
    };
    return {data, targets, version: digest(JSON.stringify(targets)).slice(0, 16)};
}
