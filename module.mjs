// module.mjs — Feature Atlas module guide scaffold, validation, and baseline CLI.
// Reads real C++ sources only; generates/validates <project>/.feature-atlas/modules/<id>.json.
// The fingerprint algorithm matches index.mjs (same function definition + declaration,
// trimmed with blank lines dropped); function locations are parsed once per loadContext.
import {readFileSync, writeFileSync, existsSync, mkdirSync, realpathSync, lstatSync} from 'node:fs';
import {join, basename, isAbsolute, relative, resolve, sep} from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {findClass} from './index.mjs';

export const modulesSubdir = '.feature-atlas/modules';
export const digest = text => createHash('sha256').update(text).digest('hex');
const strip = text => text.replace(/\/\*[^]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"/g, m => m.replace(/[^\n]/g, ' '));
const split = text => text.replace(/^\uFEFF/, '').split(/\r?\n/);
const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Module id: lowercase alphanumerics separated by single hyphens; no path separators.
const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const isValidId = id => typeof id === 'string' && idPattern.test(id);
const classPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
const placeholderPattern = /^\s*(?:TODO|TBD)\b/i;

function isInside(base, target) {
    const rel = relative(base, target);
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

function pathExists(p) {
    try {
        lstatSync(p);
        return true;
    } catch {
        return false;
    }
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

// component: extensionless slash-separated path relative to the project root (e.g. src/Cart).
export function normalizeComponent(p) {
    return String(p).replaceAll('\\', '/')
        .replace(/^(?:\.\/)+/, '')
        .replace(/\/+$/, '')
        .replace(/\.(h|cpp|hpp)$/i, '');
}

export const isValidComponent = c =>
    typeof c === 'string' && /^[A-Za-z0-9_/-]+$/.test(c) &&
    c.split('/').every(part => part && part !== '.' && part !== '..');

// Split camelCase and underscores into a lowercase hyphenated id.
export function kebab(s) {
    return String(s)
        .replace(/_/g, '-')
        .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase();
}

export function loadComponent(root, component) {
    if (!isValidComponent(component)) return {error: 'Invalid component path · ' + component};
    let realRoot;
    try {
        realRoot = realpathSync(root);
    } catch {
        return {error: 'Project root not found · ' + root};
    }
    const readInside = rel => {
        const full = resolve(realRoot, rel);
        if (!isInside(realRoot, full)) return {error: 'Component path escapes project root · ' + component};
        if (!existsSync(full)) return null;
        let real;
        try {
            real = realpathSync(full);
        } catch {
            return {error: 'Cannot resolve path · ' + rel};
        }
        if (!isInside(realRoot, real)) return {error: 'Component path escapes project root through a symlink · ' + component};
        return {text: readFileSync(real, 'utf8')};
    };
    const header = readInside(component + '.h');
    if (header?.error) return header;
    if (!header) return {error: 'Header file not found · ' + component + '.h'};
    const cpp = readInside(component + '.cpp');
    if (cpp?.error) return cpp;
    return {
        component,
        header: {text: header.text, raw: split(header.text), code: split(strip(header.text))},
        cpp: cpp ? {text: cpp.text, raw: split(cpp.text), code: split(strip(cpp.text))} : null
    };
}

// Detect the class declared in the header; prefer an exact file-name match, then a one-letter prefix.
export function detectClassName(header, base) {
    const found = [];
    for (const line of header.code) {
        const re = /\bclass\s+(?:[A-Za-z_][A-Za-z0-9_]*_API\s+)?([A-Za-z_][A-Za-z0-9_]*)\b/g;
        for (const m of line.matchAll(re)) {
            if (/\benum\s+$/.test(line.slice(0, m.index))) continue;
            if (/^\s*;/.test(line.slice(m.index + m[0].length))) continue;
            found.push(m[1]);
        }
    }
    const uniq = [...new Set(found)];
    if (uniq.includes(base)) return base;
    const prefixed = uniq.filter(n => n.length === base.length + 1 && n.slice(1) === base);
    return prefixed.length === 1 ? prefixed[0] : null;
}

export function discover(header, cpp, className) {
    if (typeof className !== 'string' || !classPattern.test(className)) return {error: 'Invalid class name · ' + className};
    const decl = new Map(), impl = new Map();
    const cls = findClass(className, header.code);
    if (!cls) return {error: 'Class declaration not found · ' + className};
    const firstClass = cls.line;
    // Mirrors index.mjs declaration rules, accepting tab or 4-space indentation.
    const declRe = /^(?:\t| {4})(?:(?:virtual|class|const|static|inline|explicit|friend)\s+)*(?:[\w:<>&* ]+ )?(\w+)\(/;
    for (let i = firstClass + 1; i < cls.end; i++) {
        const m = header.code[i].match(declRe);
        if (m && !/^(UPROPERTY|UFUNCTION|GENERATED_BODY|return)$/.test(m[1])) decl.set(m[1], i);
    }
    // Implementation: "ReturnType ClassName::Name(" at line start; also allows commas/colons in
    // template return types. Bodiless static member definitions end with ';' and are skipped.
    if (cpp) {
        const re = new RegExp('^(?:([\\w<>&*:, ]+?) )?' + escape(className) + '::(\\w+)\\(');
        for (let i = 0; i < cpp.code.length; i++) {
            const m = cpp.code[i].match(re);
            if (!m || /^(?:return|if|else|for|while|switch|do)$/.test(m[1] ?? '')) continue;
            if (locateEnd(cpp.code, i) < 0) continue;
            impl.set(m[2], i);
        }
    }
    return {decl, impl, firstClass, names: new Set([...decl.keys(), ...impl.keys()])};
}

export function loadContext(root, component, className) {
    const loaded = loadComponent(root, component);
    if (loaded.error) return {error: loaded.error};
    const disc = discover(loaded.header, loaded.cpp, className);
    if (disc.error) return {error: disc.error};
    return {...loaded, ...disc, fns: new Map()};
}

// Resolve and cache function locations and fingerprints once per context. Member functions
// missing from the class fall back to file-scope free functions in the .cpp.
function functionInfo(ctx, name) {
    if (ctx.fns.has(name)) return ctx.fns.get(name);
    let info = null;
    const {header, cpp, decl, impl} = ctx;
    let defFile = null, start = -1;
    if (impl.has(name)) {
        defFile = cpp;
        start = impl.get(name);
    } else if (decl.has(name)) {
        defFile = header;
        start = decl.get(name);
    } else if (cpp) {
        const re = new RegExp('^(?:[\\w<>&*:,]+ )?' + escape(name) + '\\(');
        for (let i = 0; i < cpp.code.length; i++) {
            if (!re.test(cpp.code[i].trimStart())) continue;
            if (locateEnd(cpp.code, i) < 0) continue;
            defFile = cpp;
            start = i;
            break;
        }
    }
    if (defFile) {
        const end = locateEnd(defFile.code, start);
        if (end >= 0) {
            const signature = impl.has(name) && decl.has(name)
                ? header.code.slice(decl.get(name), decl.get(name) + 8).join('\n').split(';')[0].trim() : '';
            const content = [signature, ...defFile.raw.slice(start, end + 1)];
            info = {
                file: defFile, start, end,
                fingerprint: digest(content.map(l => l.trim()).filter(Boolean).join('\n'))
            };
        }
    }
    ctx.fns.set(name, info);
    return info;
}

// Locate the function body (definition file, start/end lines and indexes).
export function resolveFunction(ctx, name) {
    const info = functionInfo(ctx, name);
    return info ? {file: info.file, start: info.start, end: info.end} : null;
}

// Same function fingerprint as index.mjs (leading/trailing whitespace and blank lines ignored).
export function fingerprint(ctx, name) {
    return functionInfo(ctx, name)?.fingerprint ?? null;
}

// Section anchors are located in order by statement prefix, matching index.mjs blocks.
export function checkAnchors(ctx, name, entries) {
    const r = resolveFunction(ctx, name);
    if (!r) return [{group: entries[0]?.[0] ?? '', title: name, reason: 'not defined in code'}];
    const missing = [];
    let cursor = r.start;
    for (const [group, title, anchor] of entries) {
        while (cursor <= r.end && !(anchor.startsWith('\t') ? r.file.code[cursor] : r.file.code[cursor].trimStart()).startsWith(anchor)) cursor++;
        if (cursor > r.end) {
            missing.push({group, title, reason: 'anchor not matched · ' + anchor});
            return missing;
        }
        cursor++;
    }
    return missing;
}

export function functionNames(module) {
    const out = new Set();
    for (const notes of Object.values(module.descriptions ?? {})) {
        if (notes && typeof notes === 'object') for (const k of Object.keys(notes)) out.add(k);
    }
    return [...out];
}

function placeholderEntries(module) {
    const out = [];
    for (const [group, notes] of Object.entries(module.descriptions ?? {})) {
        if (!notes || typeof notes !== 'object') continue;
        for (const [name, note] of Object.entries(notes)) {
            if (typeof note === 'string' && placeholderPattern.test(note)) out.push(group + '/' + name);
        }
    }
    return out;
}

// Validate module JSON: schema contract + two-way check against real code.
// errors block delivery; warnings are advisory.
export function validateModule(module, ctx) {
    const errors = [], warnings = [];
    const need = (cond, msg) => { if (!cond) errors.push(msg); };
    if (!module || typeof module !== 'object' || Array.isArray(module)) {
        return {errors: ['Module must be a JSON object'], warnings};
    }
    need(isValidId(module.id), 'id must be lowercase letters, digits, and single hyphens (no path or edge hyphens)');
    need(typeof module.title === 'string' && module.title.trim(), 'title must not be empty');
    need(typeof module.className === 'string' && module.className.trim(), 'className must not be empty');
    need(typeof module.className === 'string' && classPattern.test(module.className), 'className must be a valid C++ identifier');
    need(typeof module.component === 'string' && module.component.trim(), 'component must not be empty');
    need(isValidComponent(module.component), 'component must be a relative path inside the project root (no .. or absolute paths)');
    need(Array.isArray(module.groups), 'groups must be an array');
    need(module.descriptions && typeof module.descriptions === 'object' && !Array.isArray(module.descriptions), 'descriptions must be an object');
    need(module.sections && typeof module.sections === 'object' && !Array.isArray(module.sections), 'sections must be an object');
    need(module.baseline && typeof module.baseline === 'object' && !Array.isArray(module.baseline), 'baseline must be an object');
    need(Array.isArray(module.inherited), 'inherited must be an array');
    need(Array.isArray(module.receivers), 'receivers must be an array');
    if (errors.length) return {errors, warnings};

    const names = functionNames(module);
    const seenNames = new Set(), groupIds = new Set();
    need(module.groups.length > 0, 'groups must contain at least one group');
    for (const g of module.groups) {
        if (!Array.isArray(g) || g.length !== 5) {
            errors.push('group must be a [id, title, question, note, route] tuple · ' + JSON.stringify(g));
            continue;
        }
        const [id, title, question, note, route] = g;
        if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id)) errors.push('invalid group id · ' + id);
        else if (groupIds.has(id)) errors.push('duplicate group id · ' + id);
        else groupIds.add(id);
        for (const [k, v] of [['title', title], ['question', question], ['note', note], ['route', route]])
            if (typeof v !== 'string' || !v.trim()) errors.push(`group ${id} ${k} must not be empty`);
        for (const n of String(route).split(/\s+/).filter(Boolean))
            if (!names.includes(n)) errors.push(`group ${id} route references a function missing from descriptions · ${n}`);
    }
    for (const [group, notes] of Object.entries(module.descriptions)) {
        if (!groupIds.has(group)) {
            errors.push('descriptions contains an undeclared group · ' + group);
            continue;
        }
        if (!notes || typeof notes !== 'object' || Array.isArray(notes)) {
            errors.push('descriptions.' + group + ' must be an object');
            continue;
        }
        for (const [name, note] of Object.entries(notes)) {
            if (seenNames.has(name)) warnings.push('function appears in multiple groups · ' + name);
            seenNames.add(name);
            if (typeof note !== 'string' || !note.trim()) errors.push(`${group}/${name} is missing a responsibility note`);
            else if (placeholderPattern.test(note)) warnings.push(`placeholder description needs review · ${group}/${name}`);
        }
    }
    for (const [name, list] of Object.entries(module.sections)) {
        if (!names.includes(name)) {
            errors.push('sections references an unknown function · ' + name);
            continue;
        }
        if (!Array.isArray(list)) {
            errors.push('sections.' + name + ' must be an array');
            continue;
        }
        for (const entry of list) {
            if (!Array.isArray(entry) || entry.length !== 3) {
                errors.push(`sections.${name} entries must be [group, title, anchor] triples`);
                continue;
            }
            const [group, title, anchor] = entry;
            if (typeof group !== 'string' || !groupIds.has(group)) errors.push(`sections.${name} references an unknown group · ${group}`);
            if (typeof title !== 'string' || !title.trim()) errors.push(`sections.${name} title must not be empty`);
            if (typeof anchor !== 'string' || !anchor.trim()) errors.push(`sections.${name} anchor must not be empty`);
        }
        if (!ctx?.error) for (const m of checkAnchors(ctx, name, list)) errors.push(`sections.${name} section "${m.title}" ${m.reason}`);
    }
    for (const key of Object.keys(module.baseline)) {
        if (!/^[0-9a-f]{64}$/.test(module.baseline[key])) errors.push('baseline value must be a 64-char hex fingerprint · ' + key);
        if (!names.includes(key)) warnings.push('baseline contains a function that no longer exists · ' + key);
    }
    for (const [i, s] of module.inherited.entries()) if (typeof s !== 'string' || !s.trim()) errors.push('inherited[' + i + '] must be a non-empty string');
    for (const [i, s] of module.receivers.entries()) if (typeof s !== 'string' || !s.trim()) errors.push('receivers[' + i + '] must be a non-empty string');

    // Cross-check against real code: definitions, baseline drift, and uncovered functions.
    if (!ctx?.error) {
        for (const name of names) {
            const fp = fingerprint(ctx, name);
            if (fp === null) warnings.push('definition not found in code · ' + name);
            else if (module.baseline[name] !== undefined && module.baseline[name] !== fp) warnings.push('baseline mismatch (review then run baseline --accept) · ' + name);
            else if (module.baseline[name] === undefined) warnings.push('missing baseline entry · ' + name);
        }
        for (const name of ctx.names ?? []) if (!names.includes(name)) warnings.push('function in code has no guide entry · ' + name);
    } else {
        errors.push(ctx.error);
    }
    return {errors, warnings};
}

export function computeBaseline(module, ctx) {
    const baseline = {}, unresolved = [];
    for (const name of functionNames(module)) {
        const fp = fingerprint(ctx, name);
        if (fp === null) unresolved.push(name);
        else baseline[name] = fp;
    }
    return {baseline, unresolved};
}

export function diffBaseline(module, ctx) {
    const {baseline, unresolved} = computeBaseline(module, ctx);
    const stale = [], added = [], removed = [];
    for (const [name, fp] of Object.entries(baseline)) {
        if (module.baseline[name] === undefined) added.push(name);
        else if (module.baseline[name] !== fp) stale.push(name);
    }
    for (const name of Object.keys(module.baseline)) if (!(name in baseline)) removed.push(name);
    return {stale, added, removed, unresolved, baseline};
}

export function scaffoldModule({root, component, className, id, title}) {
    const norm = normalizeComponent(component);
    if (!isValidComponent(norm)) return {error: 'Invalid component path · ' + component};
    const loaded = loadComponent(root, norm);
    if (loaded.error) return loaded;
    let cls = className;
    if (!cls) cls = detectClassName(loaded.header, basename(norm));
    if (!cls) return {error: 'Could not detect the class name; pass className explicitly'};
    if (!classPattern.test(cls)) return {error: 'Invalid class name · ' + cls};
    const disc = discover(loaded.header, loaded.cpp, cls);
    if (disc.error) return disc;
    const names = [...disc.names];
    const moduleId = id ?? kebab(basename(norm));
    if (!isValidId(moduleId)) return {error: 'Invalid id; use lowercase letters, digits, and single hyphens · ' + moduleId};
    const groupId = 'overview';
    const module = {
        id: moduleId,
        title: typeof title === 'string' && title.trim() ? title : cls,
        className: cls,
        component: norm,
        groups: [[groupId, 'Overview', 'What does this class do?',
            'Scaffold draft: review this route and replace placeholder notes before accepting the baseline.',
            names.join(' ')]],
        descriptions: {[groupId]: Object.fromEntries(names.map(n => [n, 'TODO: explain ' + n]))},
        sections: {},
        baseline: {},
        inherited: [],
        receivers: []
    };
    return {module, count: names.length};
}

// Accept only module ids (no path separators or ..) and require the content id to match the file name.
export function readModule(dir, id) {
    if (!isValidId(id)) return {error: 'Invalid module id (lowercase letters, digits, and single hyphens only) · ' + id};
    let realDir;
    try {
        realDir = realpathSync(dir);
    } catch {
        return {error: 'Module directory not found · ' + dir};
    }
    const file = join(realDir, id + '.json');
    if (!existsSync(file)) return {error: 'Module not found · ' + file};
    let realFile;
    try {
        realFile = realpathSync(file);
    } catch {
        return {error: 'Cannot resolve module file · ' + file};
    }
    if (!isInside(realDir, realFile)) return {error: 'Module path escapes module directory · ' + file};
    let data;
    try {
        data = JSON.parse(readFileSync(realFile, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
        return {error: 'JSON parse failed · ' + realFile + ' · ' + e.message};
    }
    if (data?.id !== id) return {error: 'Module id does not match file name · ' + data?.id + ' ≠ ' + id};
    return {file: realFile, data};
}

function parseArgs(argv) {
    const o = {_: []};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--accept' || a === '--force' || a === '--dry-run' || a === '--help' || a === '-h') {
            o[a.replace(/^-+/, '')] = true;
        } else if (a === '--root' || a === '--modules' || a === '--id' || a === '--title') {
            if (i + 1 >= argv.length) return {error: 'Missing value for ' + a};
            o[a.slice(2)] = argv[++i];
        } else if (a.startsWith('-')) {
            return {error: 'Unknown argument · ' + a};
        } else {
            o._.push(a);
        }
    }
    return o;
}

const print = text => process.stdout.write(text + '\n');
const fail = msg => { process.stderr.write(msg + '\n'); return 1; };

function usage(msg) {
    if (msg) print(msg);
    print('Feature Atlas module guide tool');
    print('  node module.mjs scaffold <component> [className] [--id <id>] [--title <title>] [--force] [--dry-run]');
    print('  node module.mjs validate <id>');
    print('  node module.mjs baseline <id> [--accept]');
    print('  Options: --root <project root>  --modules <module directory>');
    print('  Defaults: --root is the current directory; --modules is <root>/.feature-atlas/modules');
    return msg ? 1 : 0;
}

function projectRoot(opts) {
    return resolve(opts.root ?? process.cwd());
}

function modulesPath(opts, root) {
    if (opts.modules) return {mods: resolve(opts.modules)};
    const mods = join(root, modulesSubdir);
    let realRoot;
    try {
        realRoot = realpathSync(root);
    } catch {
        return {error: 'Project root not found · ' + root};
    }
    // Check existing default path components before mkdir or write so a linked directory cannot escape the root.
    let cur = realRoot;
    for (const part of modulesSubdir.split('/')) {
        cur = join(cur, part);
        if (!pathExists(cur)) break;
        let real;
        try {
            real = realpathSync(cur);
        } catch {
            return {error: 'Cannot resolve module directory · ' + cur};
        }
        if (!isInside(realRoot, real)) return {error: 'Module directory escapes project root · ' + mods};
    }
    return {mods};
}

function cmdScaffold(opts) {
    const root = projectRoot(opts);
    const mp = modulesPath(opts, root);
    if (mp.error) return fail(mp.error);
    const mods = mp.mods;
    const rawComponent = opts._[0] ?? '';
    const component = normalizeComponent(rawComponent);
    if (!component) return usage('scaffold requires a component path');
    if (!isValidComponent(component)) return fail('Invalid component path · ' + rawComponent);
    const result = scaffoldModule({root, component, className: opts._[1], id: opts.id, title: opts.title});
    if (result.error) return fail(result.error);
    const file = join(mods, result.module.id + '.json');
    if (pathExists(file) && !opts.force) return fail('Module already exists; nothing written · ' + file + ' (use --force after reviewing)');
    const text = JSON.stringify(result.module, null, 2) + '\n';
    if (opts['dry-run']) {
        print(text);
        print('# Scaffold (dry run, not written) · ' + file + ' · methods ' + result.count);
        return 0;
    }
    mkdirSync(mods, {recursive: true});
    const realMods = realpathSync(mods);
    const target = join(realMods, result.module.id + '.json');
    if (!isInside(realMods, target)) return fail('Module path escapes module directory · ' + target);
    if (pathExists(target)) {
        if (lstatSync(target).isSymbolicLink()) return fail('Refusing to overwrite a symbolic link · ' + target);
        if (!opts.force) return fail('Module already exists; nothing written · ' + target + ' (use --force after reviewing)');
    }
    try {
        writeFileSync(target, text, {flag: opts.force ? 'w' : 'wx'});
    } catch (e) {
        if (e.code === 'EEXIST') return fail('Module already exists; nothing written · ' + target + ' (use --force after reviewing)');
        throw e;
    }
    print('Scaffold written · ' + target + ' · methods ' + result.count);
    print('Next: replace TODO notes in descriptions/sections, then run baseline --accept and validate.');
    return 0;
}

function cmdValidate(opts) {
    const root = projectRoot(opts);
    const mp = modulesPath(opts, root);
    if (mp.error) return fail(mp.error);
    const mods = mp.mods;
    const target = opts._[0];
    if (!target) return usage('validate requires a module id');
    const r = readModule(mods, target);
    if (r.error) return fail(r.error);
    const ctx = loadContext(root, r.data?.component, r.data?.className);
    const {errors, warnings} = validateModule(r.data, ctx);
    const head = `${r.data.id} · ${r.data.className} · ${r.data.component}`;
    if (errors.length) print(head);
    for (const e of errors) print('  ✗ ' + e);
    for (const w of warnings) print('  △ ' + w);
    if (!errors.length && !warnings.length) print('OK · ' + head);
    else if (!errors.length) print('Passed with ' + warnings.length + ' warning(s) · ' + head);
    return errors.length ? 1 : 0;
}

function cmdBaseline(opts) {
    const root = projectRoot(opts);
    const mp = modulesPath(opts, root);
    if (mp.error) return fail(mp.error);
    const mods = mp.mods;
    const target = opts._[0];
    if (!target) return usage('baseline requires a module id');
    const r = readModule(mods, target);
    if (r.error) return fail(r.error);
    const ctx = loadContext(root, r.data?.component, r.data?.className);
    if (ctx.error) return fail(ctx.error);
    const diff = diffBaseline(r.data, ctx);
    if (opts.accept) {
        // Structure, anchors, and review must be complete before writing the baseline.
        const {errors} = validateModule(r.data, ctx);
        if (errors.length) {
            for (const e of errors) print('  ✗ ' + e);
            return fail('Validation failed; refusing to update baseline · ' + r.data.id);
        }
        const pending = placeholderEntries(r.data);
        if (pending.length) {
            for (const p of pending) print('  ✗ Placeholder description · ' + p);
            return fail('Placeholder descriptions remain; replace them before updating the baseline · ' + r.data.id);
        }
        if (diff.unresolved.length) return fail('Unresolved functions; refusing to update baseline · ' + diff.unresolved.join(' '));
        writeFileSync(r.file, JSON.stringify({...r.data, baseline: diff.baseline}, null, 2) + '\n');
        print(`Baseline updated · ${r.data.id} · changed ${diff.stale.length} · added ${diff.added.length} · removed ${diff.removed.length}`);
        for (const n of diff.stale) print('  changed · ' + n);
        for (const n of diff.added) print('  added · ' + n);
        for (const n of diff.removed) print('  removed · ' + n);
        return 0;
    }
    const same = Object.keys(diff.baseline).length - diff.stale.length - diff.added.length;
    print(`Baseline review · ${r.data.id} · matching ${same} · stale ${diff.stale.length} · missing ${diff.added.length} · extra ${diff.removed.length}`);
    for (const n of diff.stale) print('  stale · ' + n);
    for (const n of diff.added) print('  missing · ' + n);
    for (const n of diff.removed) print('  extra · ' + n);
    for (const n of diff.unresolved) print('  unresolved · ' + n);
    if (diff.stale.length || diff.added.length || diff.removed.length)
        print('Review the code and notes, then run: node module.mjs baseline ' + r.data.id + ' --accept');
    return 0;
}

function main(argv) {
    const opts = parseArgs(argv);
    if (opts.error) return fail(opts.error);
    if (opts.help || opts._.length === 0) return usage();
    const cmd = opts._.shift();
    switch (cmd) {
        case 'scaffold': return cmdScaffold(opts);
        case 'validate': return cmdValidate(opts);
        case 'baseline': return cmdBaseline(opts);
        default: return fail('Unknown command · ' + cmd);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
