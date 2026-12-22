// Rider only launches the indexer installed with the plugin. Project scripts are never loaded and no HTTP server is started.
import {readFileSync, watch, existsSync, statSync, readdirSync, realpathSync} from 'node:fs';
import {resolve, relative, join, isAbsolute} from 'node:path';
import {buildIndex} from './index.mjs';

const root = resolve(process.argv[2] ?? process.cwd());
const realRoot = existsSync(root) ? realpathSync(root) : root;
const atlasDir = join(root, '.feature-atlas');
// Module configs live in <project>/.feature-atlas/modules/<id>.json.
const modulesDir = join(atlasDir, 'modules');
const MaxModuleBytes = 8 * 1024 * 1024;
const idPattern = /^[a-z0-9-]+$/;
const skipDirs = new Set(['.git', '.idea', '.feature-atlas', 'node_modules', 'build', 'dist',
    'binaries', 'intermediate', 'saved', '.vs', 'out', 'obj', 'deriveddatacache', '.cache']);
const states = new Map(); // id -> {sig, mod, error, cache, lastVersion, manifestKey}
let activeId = '', manifest = [], manifestKey = '[]', dirError = '';
let timer, full = true, pending = new Set(), stdinBuffer = '', modulesWatcher, rootWatcher, bootstrapWatcher;

function publish(value) { process.stdout.write(JSON.stringify(value) + '\n'); }
function publishError(message) { publish({error: 'Index not ready; save a file or refresh · ' + message, moduleId: activeId, modules: manifest}); }
function plainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function inside(base, target) {
    const rel = relative(base, target);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}
function ignored(path) {
    const parts = path.split('/');
    return parts.some(p => skipDirs.has(p.toLowerCase())) || /(?:^|\/)tests?\//i.test(path);
}

// component is a suffix-free relative path inside the project root; lexical check then realpath check against symlinks.
function safeComponent(component) {
    if (typeof component !== 'string' || !component) return false;
    if (component.split('/').some(part => !/^[A-Za-z0-9_](?:[A-Za-z0-9_ .-]*[A-Za-z0-9_-])?$/.test(part) || part.endsWith('.'))) return false;
    for (const ext of ['.h', '.cpp']) {
        const path = resolve(root, component + ext);
        if (!inside(root, path)) return false;
        if (existsSync(path) && !inside(realRoot, realpathSync(path))) return false;
    }
    return true;
}

function validateModule(mod, id) {
    if (!plainObject(mod)) return 'Module must be a JSON object';
    if (mod.id !== id) return 'id does not match file name · ' + mod.id;
    if (typeof mod.title !== 'string' || !mod.title.trim()) return 'title must be a non-empty string';
    if (typeof mod.className !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(mod.className)) return 'className must be a valid identifier';
    if (!safeComponent(mod.component)) return 'Invalid component · ' + mod.component;
    if (!Array.isArray(mod.groups) || !mod.groups.length) return 'Invalid groups';
    for (const g of mod.groups) {
        if (!Array.isArray(g) || g.length !== 5 || g.some(v => typeof v !== 'string' || !v.trim())) return 'Each group must be a non-empty five-string tuple';
    }
    for (const key of ['descriptions', 'sections', 'baseline']) {
        if (!plainObject(mod[key])) return 'Invalid ' + key;
    }
    for (const [group, notes] of Object.entries(mod.descriptions)) {
        if (!plainObject(notes) || Object.values(notes).some(note => typeof note !== 'string')) return 'Invalid descriptions · ' + group;
    }
    for (const [name, entries] of Object.entries(mod.sections)) {
        if (!Array.isArray(entries) || entries.some(e => !Array.isArray(e) || e.length !== 3 || e.some(v => typeof v !== 'string' || !v.trim()))) {
            return 'Invalid sections · ' + name;
        }
    }
    for (const key of ['inherited', 'receivers']) {
        if (!Array.isArray(mod[key]) || mod[key].some(v => typeof v !== 'string' || !v.trim())) return 'Invalid ' + key;
    }
    if (mod.helpers !== undefined && (!Array.isArray(mod.helpers) ||
        mod.helpers.some(v => typeof v !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)))) return 'Invalid helpers';
    if (mod.fieldPrefixes !== undefined && (!plainObject(mod.fieldPrefixes) ||
        ['before', 'nested'].some(k => mod.fieldPrefixes[k] !== undefined && typeof mod.fieldPrefixes[k] !== 'string'))) return 'Invalid fieldPrefixes';
    return '';
}

function loadModules() {
    const found = new Set(), list = [];
    dirError = '';
    if (!existsSync(modulesDir)) {
        dirError = 'No modules configured · create ' + join(modulesDir, '<id>.json') + ' or run module.mjs scaffold';
    } else {
        let realDir = null, names = [];
        try {
            realDir = realpathSync(modulesDir);
            if (!inside(realRoot, realDir)) {
                dirError = 'Module directory escapes project root · ' + modulesDir;
                realDir = null;
            } else {
                names = readdirSync(modulesDir);
            }
        } catch (e) {
            dirError = 'Module directory unreadable · ' + e.message;
        }
        if (realDir) {
            for (const name of names) {
                if (!name.endsWith('.json')) continue;
                const id = name.slice(0, -5);
                if (!idPattern.test(id)) continue;
                found.add(id);
                const file = join(modulesDir, name), prev = states.get(id);
                let text = null, error = '';
                try {
                    const real = realpathSync(file);
                    if (!inside(realDir, real)) error = 'Module path escapes module directory';
                    else {
                        const info = statSync(real);
                        if (!info.isFile()) continue;
                        if (info.size > MaxModuleBytes) error = 'Module file is too large';
                        else text = readFileSync(real, 'utf8').replace(/^\uFEFF/, '');
                    }
                } catch (e) {
                    error = 'Failed to read module · ' + e.message;
                }
                if (!error && prev && prev.sig === text) {
                    if (prev.error) continue; // Keep a broken module isolated so it does not affect the active module.
                    list.push({id, title: prev.mod.title, component: prev.mod.component});
                    continue;
                }
                let mod = null;
                if (!error) {
                    try {
                        mod = JSON.parse(text);
                        error = validateModule(mod, id);
                    } catch (e) {
                        error = 'JSON parse failed · ' + e.message;
                    }
                }
                if (error) {
                    states.set(id, {sig: text, mod: null, error, cache: {}, lastVersion: null, manifestKey: null});
                } else {
                    states.set(id, {sig: text, mod, error: '', cache: {}, lastVersion: null, manifestKey: null});
                    list.push({id, title: mod.title, component: mod.component});
                }
                if (id === activeId) full = true;
            }
        }
    }
    for (const id of [...states.keys()]) {
        if (!found.has(id)) {
            states.delete(id);
            if (id === activeId) full = true;
        }
    }
    list.sort((a, b) => a.id.localeCompare(b.id));
    manifest = list;
    manifestKey = JSON.stringify(list);
    // Default to the first module by id; if the active module disappears, fall back to the first available one.
    if (!activeId || !states.has(activeId)) {
        const next = list[0]?.id ?? '';
        if (next !== activeId) {
            activeId = next;
            full = true;
        }
    }
}

function refresh() {
    clearTimeout(timer);
    loadModules();
    setupWatchers();
    const st = states.get(activeId);
    const error = dirError || (!st ? (manifest.length ? 'Module not found · ' + activeId
        : 'No modules configured · create ' + join(modulesDir, '<id>.json')) : st.error);
    if (error) {
        full = true;
        publishError(error);
        return;
    }
    const batch = full ? null : new Set(pending);
    full = false;
    pending.clear();
    try {
        const result = buildIndex(root, st.cache, batch, st.mod.baseline, st.mod);
        if (batch && st.lastVersion === result.version && st.manifestKey === manifestKey) return;
        st.lastVersion = result.version;
        st.manifestKey = manifestKey;
        publish({...result.data, moduleId: activeId, modules: manifest});
    } catch (e) {
        full = true;
        publishError(e.message);
    }
}

function schedule() {
    clearTimeout(timer);
    timer = setTimeout(refresh, 400);
}

function reportWatchError(e) {
    publish({error: 'File watch failed · ' + e.message, moduleId: activeId, modules: manifest});
}

// Only watch project files recursively once module config exists; before that just wait for .feature-atlas/modules.
function setupWatchers() {
    if (existsSync(modulesDir)) {
        if (bootstrapWatcher) {
            bootstrapWatcher.close();
            bootstrapWatcher = null;
        }
        if (!rootWatcher) {
            try {
                rootWatcher = watch(root, {recursive: true}, (_, name) => {
                    if (!name) full = true;
                    else {
                        const path = relative(root, join(root, name)).replaceAll('\\', '/');
                        if (!path || path.startsWith('..') || isAbsolute(path) || ignored(path)) return;
                        if (/\.(h|cpp)$/.test(path)) pending.add(path);
                        else if (!path.includes('.') && (!existsSync(join(root, path)) || statSync(join(root, path), {throwIfNoEntry: false})?.isDirectory())) full = true;
                        else return;
                    }
                    schedule();
                });
                rootWatcher.on('error', reportWatchError);
            } catch (e) {
                reportWatchError(e);
            }
        }
        if (!modulesWatcher) {
            try {
                modulesWatcher = watch(modulesDir, (_, name) => {
                    if (!name || String(name).endsWith('.json')) schedule();
                });
                modulesWatcher.on('error', e => publish({error: 'Module watch failed · ' + e.message, moduleId: activeId, modules: manifest}));
            } catch (e) {
                publish({error: 'Module watch failed · ' + e.message, moduleId: activeId, modules: manifest});
            }
        }
        return;
    }
    if (rootWatcher) {
        rootWatcher.close();
        rootWatcher = null;
    }
    if (modulesWatcher) {
        modulesWatcher.close();
        modulesWatcher = null;
    }
    const hasAtlas = existsSync(atlasDir);
    const base = hasAtlas ? atlasDir : root;
    const target = hasAtlas ? 'modules' : '.feature-atlas';
    if (bootstrapWatcher && bootstrapWatcher.base === base) return;
    if (bootstrapWatcher) bootstrapWatcher.close();
    try {
        const w = watch(base, (_, name) => {
            if (!name || String(name) === target) schedule();
        });
        w.on('error', reportWatchError);
        w.base = base;
        bootstrapWatcher = w;
    } catch (e) {
        reportWatchError(e);
    }
}

function handleLine(line) {
    if (!line) {
        full = true;
        refresh();
        return;
    }
    let message;
    try {
        message = JSON.parse(line);
    } catch {
        return;
    }
    if (message && typeof message.select === 'string' && idPattern.test(message.select)) {
        if (message.select !== activeId) {
            activeId = message.select;
            pending.clear();
        }
        full = true;
        refresh();
    }
}

process.stdin.on('data', chunk => {
    stdinBuffer += chunk.toString();
    let index;
    while ((index = stdinBuffer.indexOf('\n')) >= 0) {
        const line = stdinBuffer.slice(0, index).replace(/\r$/, '').trim();
        stdinBuffer = stdinBuffer.slice(index + 1);
        handleLine(line);
    }
});
process.stdin.on('end', () => {
    clearTimeout(timer);
    rootWatcher?.close();
    modulesWatcher?.close();
    bootstrapWatcher?.close();
});

refresh();
