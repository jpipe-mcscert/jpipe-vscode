import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { atPointer, checkItem, globMatches, globState, matchesGlob, nameMatcher, observedBy, refusal } from '../src/extension/runner/observed.js';
import type { Observed } from '../src/extension/runner/library-scan.js';
import type { LibraryStep } from '../src/extension/runner/step-binding.js';

/**
 * What an evidence's step observes, as the Outline lists it under the evidence: resolved and
 * matched as jpipe-runner does (its `docs/observables.md`), then checked on disk. A path resolved
 * against the wrong directory, or a glob matched otherwise than the runner matches it, would say a
 * file is there that a run will not find, or the reverse.
 */

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'jpipe-observed-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const file = (relative: string, text = 'x'): string => {
    const at = join(root, relative);
    mkdirSync(join(at, '..'), { recursive: true });
    writeFileSync(at, text);
    return at;
};

const step = (observes: Observed[], library = join(root, 'checks', 'steps.py')): LibraryStep =>
    ({ kind: 'evidence', ids: ['e'], libraryUri: pathToFileURL(library).toString(), line: 0, observes });
const items = (...steps: LibraryStep[]) => observedBy(steps, uri => fileURLToPath(uri));

describe('what a step observes', () => {

    test('is relative to the library\'s file, `..` resolved as text', () => {
        const [log, version] = items(step([
            { parameter: 'log', kind: 'file', path: 'build/../tests.log' },
            { parameter: 'v', kind: 'json', path: '../package.json', pointer: '/version' }
        ]));
        expect(log).toMatchObject({ kind: 'file', path: join(root, 'checks', 'tests.log'), glob: false, parameters: ['log'] });
        expect(version).toMatchObject({ kind: 'json', path: join(root, 'package.json'), pointer: '/version' });
    });

    test('is listed once, with every parameter that receives it', () => {
        const listed = items(
            step([{ parameter: 'a', kind: 'file', path: 'x.log' }]),
            step([{ parameter: 'b', kind: 'file', path: 'x.log' }, { parameter: 'ci', kind: 'env', name: 'CI' }]));
        expect(listed.map(i => [i.kind, i.parameters])).toEqual([['file', ['a', 'b']], ['env', ['ci']]]);
    });

    // jpipe-runner's `_checked` and `_canonical`, in `observables.py`.
    test.each([
        ['', 'an empty path'],
        ['/etc/hosts', 'an absolute path'],
        ['C:/logs/a.log', 'an absolute path'],
        ['src/', 'a directory'],
        ['build\\', 'a directory'],
        ['.', 'a directory'],
        ['build/..', 'a directory'],
        ['../..', 'a directory'],
        ['build/**.xml', '"**" inside a name'],
        ['build/*/../x.xml', '".." after a wildcard']
    ])('%j is refused, as jpipe-runner refuses it', (written, says) => {
        expect(refusal(written)).toContain(says);
    });

    test('a path the runner takes is not refused', () => {
        expect(refusal('../shared/*.yml')).toBeUndefined();
        expect(refusal('build/**/*.xml')).toBeUndefined();
        expect(refusal('./build/../CHANGELOG.md')).toBeUndefined();
    });
});

describe('a glob, as jpipe-runner matches it', () => {
    const matches = (pattern: string, file: string) => matchesGlob(pattern.split('/'), file.split('/'));

    test.each([
        ['*.xml', 'a.xml', true],
        ['*.xml', 'old/a.xml', false],                 // `*` stays within one name
        ['**/*.md', 'a.md', true],                     // `**` is any number of directories, none included
        ['**/*.md', 'x/y/b.md', true],
        ['**', 'a/b/c.txt', true],                     // a trailing `**` is every file below
        ['a?.txt', 'ab.txt', true],
        ['[ab].txt', 'c.txt', false],
        ['[!ab].txt', 'c.txt', true],
        ['*.MD', 'a.md', false],                       // case sensitive
        ['*', '.hidden', true]                         // a leading dot is matched like any name
    ])('%s against %s is %s', (pattern, path, expected) => {
        expect(matches(pattern, path)).toBe(expected);
    });

    // What CPython 3.11's `fnmatch.fnmatchcase`, the runner's, answers for each: computed, not written by hand.
    test.each([
        ["[^a].txt", "a.txt", true],
        ["[^a].txt", "^.txt", true],
        ["[^a].txt", "b.txt", false],
        ["[!a].txt", "a.txt", false],
        ["[!a].txt", "b.txt", true],
        ["[z-a].txt", "m.txt", false],
        ["[z-a].txt", "z.txt", false],
        ["[a-cx-z].log", "y.log", true],
        ["[a-cx-z].log", "m.log", false],
        ["[]a].md", "]a.md", false],
        ["[]a].md", "]..md", false],
        ["[]a].md", "].md", true],
        ["[!]a].md", "b.md", true],
        ["[!]a].md", "].md", false],
        ["[a-].txt", "-.txt", true],
        ["[-a].txt", "-.txt", true],
        ["[.txt", "[.txt", true],
        ["[!].txt", "x.txt", false],
        ["a[*]b", "a*b", true],
        ["a[*]b", "axb", false],
        ["*.[ch]", "x.c", true],
        ["*.[ch]", "x.h", true],
        ["*.[ch]", "x.o", false],
        ["[\\]x", "\\x", true],
        ["[[]slug]", "[slug]", true],
        ["?.md", "é.md", true],
        ["a[&&b]c", "a&c", true],
        ["[a-c-e]", "d", false],
        ["[a-c-e]", "-", true],
        ["?.md", "😀.md", true],
        ["[😀].md", "😀.md", true],
        ["[!😀].md", "😀.md", false],
        ["[a-😀].md", "b.md", true],
        ["[😀-a].md", "b.md", false],
        ["??.md", "😀.md", false],
        ["*😀*", "a😀b", true]
    ])('a name %j against %j is %s, as fnmatchcase says', (pattern, name, expected) => {
        expect(nameMatcher(pattern).test(name)).toBe(expected);
    });

    test('finds the files below its literal part, sorted, symbolic links followed', async () => {
        const b = file('build/reports/b.xml');
        const a = file('build/reports/a.xml');
        file('build/reports/notes.txt');
        const deep = file('build/reports/old/c.xml');
        symlinkSync(a, join(root, 'build', 'reports', 'link.xml'));
        expect(await globMatches(join(root, 'build', 'reports'), ['*.xml'])).toEqual({
            files: [a, b, join(root, 'build', 'reports', 'link.xml')], more: false
        });
        expect((await globMatches(join(root, 'build'), ['**', '*.xml'])).files).toContain(deep);
    });

    test('follows a link to a directory for a name of the pattern, as Path.glob does, never for **', async () => {
        const report = file('real/r.log');
        file('build/.keep');
        symlinkSync(join(root, 'real'), join(root, 'build', 'linked'), 'dir');
        expect((await globMatches(join(root, 'build'), ['*', '*.log'])).files).toEqual([join(root, 'build', 'linked', 'r.log')]);
        expect((await globMatches(join(root, 'build'), ['**', '*.log'])).files).toEqual([]);
        expect(report).toBeTruthy();
    });

    test('a walk stopped at its limit before any match does not say nothing matches', async () => {
        file('a/1.txt'); file('a/2.txt'); file('z/hit.log');
        const stopped = await globMatches(root, ['**', '*.log'], 2);
        expect(stopped).toEqual({ files: [], more: true });
        expect(globState(stopped)).toMatchObject({ state: 'unchecked' });
        expect(globState({ files: [], more: false })).toEqual({ state: 'missing', reason: 'matches no file' });
    });

    test('is split at the wildcards the step wrote, not those of the library\'s own folder', async () => {
        const log = file('proj[v2]/build/a.log');
        const library = join(root, 'proj[v2]', 'steps.py');
        const [glob] = items(step([{ parameter: 'l', kind: 'file', path: './build/*.log' }], library));
        expect(glob).toMatchObject({ anchor: join(root, 'proj[v2]', 'build'), pattern: ['*.log'] });
        expect(await checkItem(glob)).toMatchObject({ state: 'matches', files: [log] });
    });
});

describe('what the disk says', () => {
    const one = (observed: Observed) => items(step([observed], join(root, 'steps.py')))[0];

    test('a file is found with its size, or missing', async () => {
        file('CHANGELOG.md', '1234');
        expect(await checkItem(one({ parameter: 'c', kind: 'file', path: 'CHANGELOG.md' }))).toEqual({ state: 'found', size: 4 });
        expect(await checkItem(one({ parameter: 'c', kind: 'file', path: 'NOPE.md' }))).toEqual({ state: 'missing', reason: 'not found' });
    });

    test('a directory is not a file', async () => {
        mkdirSync(join(root, 'docs'));
        expect(await checkItem(one({ parameter: 'd', kind: 'file', path: 'docs' }))).toEqual({ state: 'missing', reason: 'not a file' });
    });

    test('a glob lists what it matches, or says it matches nothing', async () => {
        file('a.log');
        expect(await checkItem(one({ parameter: 'l', kind: 'file', path: '*.log' }))).toMatchObject({ state: 'matches', files: [join(root, 'a.log')] });
        expect(await checkItem(one({ parameter: 'l', kind: 'file', path: '*.xml' }))).toEqual({ state: 'missing', reason: 'matches no file' });
    });

    test('a JSON value is shown, or why it cannot be read', async () => {
        file('package.json', JSON.stringify({ version: '1.4.2', 'a/b': { '~': [true] } }));
        file('broken.json', '{');
        const check = (path: string, pointer?: string) =>
            checkItem(one({ parameter: 'v', kind: 'json', path, ...(pointer === undefined ? {} : { pointer }) }));
        expect(await check('package.json', '/version')).toEqual({ state: 'value', value: '"1.4.2"' });
        expect(await check('package.json', '/a~1b/~0/0')).toEqual({ state: 'value', value: 'true' });
        expect(await check('package.json', '/name')).toEqual({ state: 'missing', reason: '/name designates nothing' });
        expect(await check('broken.json', '/version')).toEqual({ state: 'missing', reason: 'not JSON' });
    });

    test('a refused path is said so, and what only a run reads is not checked', async () => {
        expect(await checkItem(one({ parameter: 'x', kind: 'file', path: 'src/' }))).toMatchObject({ state: 'refused' });
        expect(await checkItem(one({ parameter: 'ci', kind: 'env', name: 'CI' }))).toMatchObject({ state: 'unchecked' });
        expect(await checkItem(one({ parameter: 'h', kind: 'other', text: 'Host("x")' }))).toMatchObject({ state: 'unchecked' });
    });

    test('a JSON pointer follows RFC 6901', () => {
        expect(atPointer({ a: [1, 2] }, '/a/1')).toEqual({ value: 2 });
        expect(atPointer({ a: [1, 2] }, '/a/2')).toBeUndefined();
        expect(atPointer({ a: 1 }, undefined)).toEqual({ value: { a: 1 } });
        expect(atPointer({ a: 1 }, 'a')).toBeUndefined();
    });
});
