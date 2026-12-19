'use strict';

// Small XML subset for RSS fixtures. Preserve the order of text, CDATA and child elements.
class Element {
    constructor(name) {
        this.name = name;
        this.children = [];
    }

    get textContent() {
        return this.children.map(child => typeof child === 'string' ? child : child.textContent).join('');
    }

    getElementsByTagName(name) {
        const matches = [];
        for (const child of this.children) {
            if (typeof child === 'string') continue;
            if (child.name === name) matches.push(child);
            matches.push(...child.getElementsByTagName(name));
        }
        return matches;
    }

    querySelector(selector) {
        if (selector !== 'rss > channel') throw new Error('Unsupported selector: ' + selector);
        for (const rss of this.getElementsByTagName('rss')) {
            const channel = rss.children.find(child => child.name === 'channel');
            if (channel) return channel;
        }
        return null;
    }
}

function decode(text) {
    const entities = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
    return text.replace(/&(?:(amp|lt|gt|apos|quot);)?/g, (_, name) => {
        if (!name) throw new Error('Invalid XML entity');
        return entities[name];
    });
}

function parseXml(xml) {
    const doc = new Element('#document');
    const stack = [doc];
    const token = /<\?xml\s[^?]*\?>|<!--.*?-->|<!\[CDATA\[(.*?)\]\]>|<\/([\w:.-]+)\s*>|<([a-zA-Z_:][\w:.-]*)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)/sy;
    try {
        while (token.lastIndex < xml.length) {
            const [raw, cdata, close, open, attrs, selfClosing, text] = token.exec(xml);
            const parent = stack.at(-1);
            if (close) {
                if (parent.name !== close) throw new Error('Mismatched closing tag');
                stack.pop();
            } else if (open) {
                decode(attrs);
                const child = new Element(open);
                parent.children.push(child);
                if (!selfClosing) stack.push(child);
            } else if (cdata !== undefined || text !== undefined) {
                if (parent === doc) {
                    if (raw.trim()) throw new Error('Text outside root');
                } else {
                    parent.children.push(cdata ?? decode(text));
                }
            }
        }
        if (stack.length !== 1 || doc.children.length !== 1) throw new Error('Incomplete XML document');
    } catch {
        doc.children = [new Element('parsererror')];
    }
    return doc;
}

// Flush promise jobs, including those crossing the vm boundary, between timer callbacks.
const flush = () => new Promise(resolve => setImmediate(resolve));

function fakeClock(start) {
    let time = start, serial = 0;
    const timers = new Map();
    function setTimer(fn, delay) {
        timers.set(++serial, { fn, at: time + delay });
        return serial;
    }
    async function tick(ms = 0) {
        const target = time + ms;
        await flush();
        for (let i = 0; i < 1000; i++) {
            const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
            if (!next || next[1].at > target) {
                time = target;
                return;
            }
            const [id, { at, fn }] = next;
            time = at;
            timers.delete(id);
            fn();
            await flush();
        }
        throw new Error('Timer loop');
    }
    return { now: () => time, setTimer, clearTimer: id => timers.delete(id), tick, timers };
}

function fakeLocks() {
    const queue = [];
    let holder = null;
    async function grant() {
        if (holder || !queue.length) return;
        holder = queue.shift();
        const { name, signal, cancel, callback, resolve, reject } = holder;
        signal.removeEventListener('abort', cancel);
        try {
            resolve(await callback({ name, mode: 'exclusive' }));
        } catch (error) {
            reject(error);
        } finally {
            holder = null;
            grant();
        }
    }
    function request(name, { signal, mode }, callback) {
        return new Promise((resolve, reject) => {
            const entry = { name, mode, signal, callback, resolve, reject };
            entry.cancel = () => {
                queue.splice(queue.indexOf(entry), 1);
                reject(signal.reason);
            };
            queue.push(entry);
            if (signal.aborted) return entry.cancel();
            signal.addEventListener('abort', entry.cancel, { once: true });
            queueMicrotask(grant);
        });
    }
    return { request, queue, get holder() { return holder; } };
}

// Deliberately ignores abort. Leave a call unresolved to simulate a hung transport.
function fakeFetch(clock) {
    const calls = [];
    function fetchText(url, { signal }) {
        return new Promise((resolve, reject) => {
            calls.push({
                url, signal, at: clock.now(), reject,
                reply(text = '<rss><channel/></rss>', status = 200, contentType = 'text/xml; charset=UTF-8') {
                    resolve({ text, status, contentType });
                }
            });
        });
    }
    return { calls, fetchText };
}

// Just enough page for the real ToastModule. `shown` lists toast texts in display order.
function fakePage(clock) {
    const shown = [], listeners = [];
    class Node {
        style = {};
        contains() { return true; }
        appendChild(child) {
            child.parentNode = this;
            if (child.textContent !== undefined) shown.push(child.textContent);
        }
        remove() { this.parentNode = null; }
    }
    const document = {
        visibilityState: 'visible', body: new Node(),
        createElement: () => new Node(), getElementById: () => null,
        addEventListener(type, fn) { if (type === 'visibilitychange') listeners.push(fn); }
    };
    function setVisibility(state) {
        document.visibilityState = state;
        for (const fn of [...listeners]) fn();
    }
    const globals = { document, requestAnimationFrame: fn => clock.setTimer(fn, 16),
        setTimeout: clock.setTimer, clearTimeout: clock.clearTimer };
    return { document, shown, listeners, setVisibility, globals };
}

module.exports = { parseXml, fakeClock, fakeLocks, fakeFetch, fakePage, flush };
