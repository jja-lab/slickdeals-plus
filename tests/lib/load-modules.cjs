'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function scriptPath() {
    const root = path.resolve(__dirname, '../..');
    const files = fs.readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isFile() && /^slickdeals-plus-v.*\.js$/.test(entry.name))
        .map(entry => entry.name);
    if (files.length !== 1) {
        throw new Error(`Expected one slickdeals-plus-v*.js at repo root, found ${files.join(', ') || 'none'}`);
    }
    return path.join(root, files[0]);
}

function splitSource(text) {
    const markers = [...text.matchAll(/^    \(async function init\(\) \{$/gm)];
    if (markers.length !== 1) {
        throw new Error(`Expected one init marker, found ${markers.length}`);
    }
    const start = markers[0].index;
    return { beforeInit: text.slice(0, start), fromInit: text.slice(start) };
}

function readSource() {
    const file = scriptPath();
    const text = fs.readFileSync(file, 'utf8');
    return { path: file, text, ...splitSource(text) };
}

const required = [
    'ToastModule', 'ConstantsModule', 'ValidationModule', 'UtilsModule',
    'LinkResolutionModule', 'GlitchAlertModule', 'DataModule', 'SettingsModule',
    'MenuModule', 'StylesModule', 'ProcessingModule', 'SortingModule', 'log', 'safeExecute',
];

function loadModules({ source, store = new Map(), globals = {} } = {}) {
    const { beforeInit } = source === undefined ? readSource() : splitSource(source);
    const local = new Map();
    const logs = [];
    const context = {
        console: Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(level =>
            [level, (...args) => logs.push([level, ...args])])),
        GM_getValue: (key, fallback) => store.has(key) ? store.get(key) : fallback,
        GM_setValue: (key, value) => { store.set(key, value); },
        localStorage: {
            getItem: key => local.get(String(key)) ?? null,
            setItem: (key, value) => { local.set(String(key), String(value)); },
            removeItem: key => { local.delete(String(key)); },
            clear: () => local.clear(),
        },
        setTimeout, clearTimeout, URL, window: {},
        ...globals,
    };

    // Discover candidates without assuming indentation. Only export names
    // visible at the end of the IIFE, so nested declarations stay private.
    const extra = new Set();
    for (const [, name] of beforeInit.matchAll(/\b(?:const|function)\s+([\w$]+Module)\b/g)) {
        if (!required.includes(name)) extra.add(name);
    }
    const optional = [...extra].map(name =>
        `...(typeof ${name} !== "undefined" && { ${name} })`);

    // Close the IIFE instead of running init. Direct references preserve factories
    // and produce a named ReferenceError for missing required bindings.
    const code = beforeInit + '\nreturn { ' + [...required, ...optional].join(', ') + ' };\n})();';
    const modules = vm.runInNewContext(code, context, { filename: 'slickdeals-plus.js' });
    for (const name of required) {
        if (modules[name] == null) throw new Error(`Missing binding ${name}`);
    }
    return { ...modules, logs };
}

module.exports = { loadModules, readSource, scriptPath };
