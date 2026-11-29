/**
 * What an evidence's step observes, as the activity's Outline lists it under the evidence, and
 * whether it is there. No VS Code, so it is tested (jpipe-vscode ADR-VSC-0004).
 *
 * A step declares what it observes in its decorator, `observes={"log": "build/tests.log"}`, which
 * the library scan reads without running the library (`library-scan.ts`). Only evidence observes,
 * so only an evidence has these rows. The rules are jpipe-runner's (its `docs/observables.md`):
 *
 * - a path is relative to the file that declares the step, `.` and `..` resolved as text;
 * - a path holding `*`, `?` or `[` is a glob: `*`, `?` and `[ab]` within one name, `**` as a whole
 *   name for any number of directories, a trailing `**` for every file below; case sensitive, and a
 *   name starting with `.` matched like any other;
 * - what the runner refuses when it imports the library (an absolute path, a directory, `**` inside
 *   a name, `..` after a wildcard) is said, in its words.
 *
 * Whether a file is there is checked on disk, as the files stand: an indication of what a run will
 * find, not what one found, which the Results view keeps. An environment variable and an
 * observable of the library's own are read only by the run, and are listed unchecked.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Observed } from './library-scan.js';
import type { LibraryStep } from './step-binding.js';

/** One thing a step observes, with the parameters that receive it. */
export type ObservedItem = { key: string; parameters: string[] } & (
    | {
        kind: 'file'; path: string; glob: boolean; refused?: string;
        /** For a glob: the directory it is matched below, and what it matches there, name by name. */
        anchor?: string; pattern?: readonly string[];
    }
    | { kind: 'json'; path: string; pointer?: string; refused?: string }
    | { kind: 'env'; name: string }
    | { kind: 'other'; text: string }
);

/** What the disk says about an item. */
export type ObservedState =
    | { state: 'found'; size: number }
    | { state: 'matches'; files: string[]; more: boolean }
    | { state: 'value'; value: string }
    | { state: 'missing'; reason: string }
    | { state: 'refused'; reason: string }
    | { state: 'unchecked'; reason: string };

const GLOB_CHARACTERS = /[*?[]/;

/**
 * Why jpipe-runner refuses the written path `written` when it imports the library, if it does: a
 * port of its `_checked` and `_canonical` (`observables.py`), in its words.
 */
export function refusal(written: string): string | undefined {
    if (written.trim() === '') return 'an empty path, which jpipe-runner refuses: paths are non-empty strings';
    if (written.startsWith('/') || written.startsWith('\\') || /^[A-Za-z]:/.test(written)) {
        return 'an absolute path, which jpipe-runner refuses: a path is relative to the library\'s file';
    }
    const glob = JSON.stringify(trimSeparators(written) + '/**/*');
    const directory = `a directory, which jpipe-runner refuses: observe the files it holds, with a glob such as ${glob}`;
    if (written.endsWith('/') || written.endsWith('\\')) return directory;
    if (written.replace(/\\/g, '/').split('/').some(part => part.includes('**') && part !== '**')) {
        return 'a "**" inside a name, which jpipe-runner refuses: "**" matches any depth only as a whole part of a path';
    }
    const parts = written.split('/');
    const first = parts.findIndex(part => GLOB_CHARACTERS.test(part));
    const wild = first < 0 ? parts.length : first;
    if (parts.slice(wild).includes('..')) return 'a ".." after a wildcard, which jpipe-runner refuses';
    const literal = path.posix.normalize(parts.slice(0, wild).join('/') || '.');
    const kept = [...(literal === '.' ? [] : literal.split('/')), ...parts.slice(wild).filter(part => part !== '' && part !== '.')];
    if (kept.length === 0 || kept.at(-1) === '..') return directory;
    return undefined;
}

/** `written` without the separators that end it, as the runner's `rstrip("/\\")`. */
function trimSeparators(written: string): string {
    let end = written.length;
    while (end > 0 && (written[end - 1] === '/' || written[end - 1] === '\\')) end--;
    return written.slice(0, end);
}

/**
 * A glob written in the library at `libraryPath`, split as jpipe-runner's `_canonical` splits it:
 * the directory its literal part names, resolved from the library's folder, and the names after
 * the first wildcard, `.` and empty ones left out.
 */
export function globParts(libraryPath: string, written: string): { anchor: string; pattern: string[] } {
    const parts = written.split('/');
    const first = parts.findIndex(part => GLOB_CHARACTERS.test(part));
    return {
        anchor: path.resolve(path.dirname(libraryPath), parts.slice(0, first).join('/') || '.'),
        pattern: parts.slice(first).filter(part => part !== '' && part !== '.')
    };
}

/** Python's own order of strings, by code point, as `sorted()` gives them: not the locale's. */
export const byCodePoint = (a: string, b: string): number => Number(a > b) - Number(a < b);

/** `written`, relative to the library at `libraryPath`, as the path it names. */
function resolved(libraryPath: string, written: string): string {
    return path.resolve(path.dirname(libraryPath), written);
}

/**
 * What `steps` observe, each thing once, in the order declared; `pathOf` turns a library's URI into
 * its path on disk. Two steps of one evidence (which the runner refuses) are both read.
 */
export function observedBy(steps: readonly LibraryStep[], pathOf: (uri: string) => string): ObservedItem[] {
    const items = new Map<string, ObservedItem>();
    for (const step of steps) {
        for (const observed of step.observes ?? []) {
            const item = itemOf(observed, pathOf(step.libraryUri));
            const known = items.get(item.key) ?? item;
            if (observed.parameter && !known.parameters.includes(observed.parameter)) known.parameters.push(observed.parameter);
            items.set(item.key, known);
        }
    }
    return [...items.values()];
}

function itemOf(observed: Observed, libraryPath: string): ObservedItem {
    switch (observed.kind) {
        case 'file': {
            const glob = GLOB_CHARACTERS.test(observed.path);
            const refused = refusal(observed.path);
            if (refused) return { key: `file:${libraryPath}>${observed.path}`, parameters: [], kind: 'file', path: observed.path, glob, refused };
            if (!glob) {
                const at = resolved(libraryPath, observed.path);
                return { key: `file:${at}`, parameters: [], kind: 'file', path: at, glob };
            }
            // Only what the step wrote is a pattern: a wildcard character in the library's own
            // folder (`proj[v2]/`) names that folder, as the runner, which resolves from there, reads it.
            const { anchor, pattern } = globParts(libraryPath, observed.path);
            const at = path.join(anchor, ...pattern);
            return { key: `file:${at}`, parameters: [], kind: 'file', path: at, glob, anchor, pattern };
        }
        case 'json': {
            const refused = refusal(observed.path)
                ?? (GLOB_CHARACTERS.test(observed.path) ? 'a glob, which a JSON value cannot be read from: it names one file' : undefined);
            const at = refused ? observed.path : resolved(libraryPath, observed.path);
            return {
                key: `json:${libraryPath}>${at}#${observed.pointer ?? ''}`, parameters: [], kind: 'json', path: at,
                ...(observed.pointer === undefined ? {} : { pointer: observed.pointer }),
                ...(refused ? { refused } : {})
            };
        }
        case 'env':
            return { key: `env:${observed.name}`, parameters: [], kind: 'env', name: observed.name };
        case 'other':
            return { key: `other:${libraryPath}>${observed.text}`, parameters: [], kind: 'other', text: observed.text };
    }
}

/**
 * A name of a path, as a regular expression: a port of CPython's `fnmatch.translate`, which
 * jpipe-runner's `fnmatchcase` uses, so that `[^a]` is `^` or `a`, `[!a]` is anything but `a`, an
 * invalid range such as `z-a` is dropped, and an empty class matches nothing. It reads code points,
 * as Python reads characters, so `?` is one emoji, not half of one.
 */
export function nameMatcher(name: string): RegExp {
    const chars = Array.from(name);
    let source = '';
    let i = 0;
    while (i < chars.length) {
        const c = chars[i++];
        if (c === '*') source += '.*';
        else if (c === '?') source += '.';
        else if (c === '[') {
            const end = classEnd(chars, i);
            if (end < 0) {
                source += String.raw`\[`;
            } else {
                source += characterClass(chars, i, end);
                i = end + 1;
            }
        } else source += c.replaceAll(/[.*+?^${}()|[\]\\/]/gu, String.raw`\$&`);
    }
    return new RegExp(`^(?:${source})$`, 'su');
}

/** Where the class whose `[` is just before `start` ends, at its `]`; -1 when it never does. */
function classEnd(chars: readonly string[], start: number): number {
    let j = start;
    if (chars[j] === '!') j++;
    if (chars[j] === ']') j++;
    while (j < chars.length && chars[j] !== ']') j++;
    return j < chars.length ? j : -1;
}

/** A class's own characters, escaped for a JavaScript class in `u` mode. */
const inClass = (text: string): string => text.replaceAll('\\', String.raw`\\`).replaceAll(']', String.raw`\]`);

/** The class `chars[start..end)`, as `fnmatch.translate` writes it, for JavaScript. */
function characterClass(chars: readonly string[], start: number, end: number): string {
    const written = chars.slice(start, end);
    const stuff = written.includes('-')
        ? rangeChunks(chars, start, end).map(chunk => inClass(chunk).replaceAll('-', String.raw`\-`)).join('-')
        : inClass(written.join(''));
    if (stuff === '') return '(?!)';
    if (stuff === '!') return '.';
    if (stuff.startsWith('!')) return `[^${stuff.slice(1)}]`;
    if (stuff.startsWith('^') || stuff.startsWith('[')) return `[\\${stuff}]`;
    return `[${stuff}]`;
}

const codePoint = (text: string, at: 'first' | 'last'): number => {
    const points = Array.from(text);
    return (at === 'first' ? points[0] : points.at(-1))!.codePointAt(0)!;
};

/**
 * The class `chars[start..end)` cut at the hyphens that make ranges, as `fnmatch.translate` cuts
 * it, with the empty ranges (`z-a`), invalid in a regular expression, removed.
 */
function rangeChunks(chars: readonly string[], start: number, end: number): string[] {
    const chunks: string[] = [];
    const hyphen = (from: number): number => {
        const at = chars.indexOf('-', from);
        return at < end ? at : -1;
    };
    let i = start;
    let k = hyphen(chars[start] === '!' ? start + 2 : start + 1);
    while (k >= 0) {
        chunks.push(chars.slice(i, k).join(''));
        i = k + 1;
        k = hyphen(k + 3);
    }
    const chunk = chars.slice(i, end).join('');
    if (chunk) chunks.push(chunk);
    else chunks[chunks.length - 1] += '-';
    for (let n = chunks.length - 1; n > 0; n--) {
        if (codePoint(chunks[n - 1], 'last') > codePoint(chunks[n], 'first')) {
            chunks[n - 1] = Array.from(chunks[n - 1]).slice(0, -1).join('') + Array.from(chunks[n]).slice(1).join('');
            chunks.splice(n, 1);
        }
    }
    return chunks;
}

/** Whether `names`, a path below the glob's anchor, is matched by `pattern`'s names. */
export function matchesGlob(pattern: readonly string[], names: readonly string[]): boolean {
    if (pattern.length === 0) return names.length === 0;
    const [first, ...rest] = pattern;
    if (first === '**') {
        // A trailing `**` is every file below: `src/**` is `src/**/*`.
        if (rest.length === 0) return names.length > 0;
        return names.some((_, i) => matchesGlob(rest, names.slice(i))) || matchesGlob(rest, names);
    }
    return names.length > 0 && nameMatcher(first).test(names[0]) && matchesGlob(rest, names.slice(1));
}

/** At most this many entries are read while matching a glob, so a wide one cannot stall the view. */
const VISIT_LIMIT = 20_000;
/** At most this many matches are kept. */
const MATCH_LIMIT = 200;
/** Directories a match is not looked for in: version control, and installed packages, which are vast. */
const PRUNED = new Set(['.git', 'node_modules']);

/** The files `pattern` (names, as `globParts` gives them) matches below `anchor`, sorted, and whether some were left out. */
export async function globMatches(anchor: string, pattern: readonly string[], limit = VISIT_LIMIT): Promise<{ files: string[]; more: boolean }> {
    const deep = pattern.includes('**');
    const files: string[] = [];
    let visits = 0;
    let more = false;
    // `Path.glob` follows a link to a directory for a name of the pattern, never for `**` (CPython
    // 3.11's `_RecursiveWildcardSelector`); past the first `**`, links are not followed here.
    const firstDeep = deep ? pattern.indexOf('**') : pattern.length;
    const follows = (depth: number, name: string): boolean => depth < firstDeep && nameMatcher(pattern[depth]).test(name);
    const walk = async (dir: string, below: string[]): Promise<void> => {
        if (more || (!deep && below.length >= pattern.length)) return;
        let entries: import('node:fs').Dirent[];
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => byCodePoint(a.name, b.name));
        // One entry at a time, depth first: the walk stops at its limits, which a parallel one would overshoot.
        for (const entry of entries) {
            if (++visits > limit || files.length >= MATCH_LIMIT) { more = true; return; }
            const names = [...below, entry.name];
            const full = path.join(dir, entry.name);
            const kind = await entryKind(entry, full); // NOSONAR: sequential on purpose, see above
            if (kind === 'directory' && !PRUNED.has(entry.name)) await walk(full, names); // NOSONAR: sequential on purpose
            else if (kind === 'linked-directory' && follows(below.length, entry.name)) await walk(full, names); // NOSONAR: sequential on purpose
            else if (kind === 'file' && matchesGlob(pattern, names)) files.push(full);
        }
    };
    await walk(anchor, []);
    files.sort(byCodePoint);
    return { files, more };
}

/** What a directory entry is, a link followed to what it names. */
async function entryKind(entry: import('node:fs').Dirent, full: string): Promise<'directory' | 'linked-directory' | 'file' | 'other'> {
    if (entry.isDirectory()) return 'directory';
    if (entry.isFile()) return 'file';
    if (!entry.isSymbolicLink()) return 'other';
    try {
        const target = await fs.stat(full);
        if (target.isDirectory()) return 'linked-directory';
        return target.isFile() ? 'file' : 'other';
    } catch {
        return 'other';
    }
}


/** How much of a JSON value the view shows. */
const VALUE_WIDTH = 60;
/** A JSON file larger than this is not read to show a value. */
const JSON_LIMIT = 5 * 1024 * 1024;

/** The value `pointer` designates in `document` (RFC 6901), if it designates one. */
export function atPointer(document: unknown, pointer: string | undefined): { value: unknown } | undefined {
    if (pointer === undefined || pointer === '') return { value: document };
    if (!pointer.startsWith('/')) return undefined;
    let current: unknown = document;
    for (const raw of pointer.slice(1).split('/')) {
        const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
        if (Array.isArray(current) && /^(0|[1-9]\d*)$/.test(key) && Number(key) < current.length) current = current[Number(key)];
        else if (current !== null && typeof current === 'object' && !Array.isArray(current) && Object.prototype.hasOwnProperty.call(current, key)) {
            current = (current as Record<string, unknown>)[key];
        } else return undefined;
    }
    return { value: current };
}

/** What a glob's matches say. A walk stopped at its limit has not looked everywhere: it cannot say nothing matches. */
export function globState({ files, more }: { files: string[]; more: boolean }): ObservedState {
    if (files.length > 0) return { state: 'matches', files, more };
    return more
        ? { state: 'unchecked', reason: 'too many files to look through here; a run looks through them all' }
        : { state: 'missing', reason: 'matches no file' };
}

/** What the disk says about `item`, now. */
export async function checkItem(item: ObservedItem): Promise<ObservedState> {
    if (item.kind === 'env') return { state: 'unchecked', reason: 'an environment variable, read when the run starts' };
    if (item.kind === 'other') return { state: 'unchecked', reason: 'read only when the step runs' };
    if (item.refused) return { state: 'refused', reason: item.refused };
    if (item.kind === 'file' && item.glob && item.anchor && item.pattern) {
        return globState(await globMatches(item.anchor, item.pattern));
    }
    let stat: import('node:fs').Stats;
    try {
        stat = await fs.stat(item.path);
    } catch {
        return { state: 'missing', reason: 'not found' };
    }
    if (!stat.isFile()) return { state: 'missing', reason: 'not a file' };
    if (item.kind === 'file') return { state: 'found', size: stat.size };
    if (stat.size > JSON_LIMIT) return { state: 'found', size: stat.size };
    let document: unknown;
    try {
        document = JSON.parse(await fs.readFile(item.path, 'utf8'));
    } catch {
        return { state: 'missing', reason: 'not JSON' };
    }
    const found = atPointer(document, item.pointer);
    if (!found) return { state: 'missing', reason: `${item.pointer} designates nothing` };
    const shown = JSON.stringify(found.value) ?? 'null';
    return { state: 'value', value: shown.length > VALUE_WIDTH ? `${shown.slice(0, VALUE_WIDTH - 1)}…` : shown };
}
