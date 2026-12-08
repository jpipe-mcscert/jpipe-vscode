/**
 * Starting a model: the skeleton every feature writes, and the completions that offer it.
 *
 * The failures that matter are the ones that sent this back to an audit: a completion that is not
 * offered where a model starts (an empty file, an empty body), and one that is offered but writes
 * text that does not build. Each accepted completion is therefore applied, re-parsed and
 * re-validated, and a model it starts must come out with no diagnostic at all.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, test } from 'vitest';
import { EmptyFileSystem, type LangiumDocument } from 'langium';
import { parseHelper } from 'langium/test';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { CompletionItemKind, InsertTextFormat, type CompletionItem, type TextEdit } from 'vscode-languageserver';
import {
    SNIPPET_TEXT, UNLABELLED_TEXT, createJpipeServices, modelNameFor, modelSkeleton, skeletonBody, type Unit
} from 'jpipe-language';

let services: ReturnType<typeof createJpipeServices>;
let parse: ReturnType<typeof parseHelper<Unit>>;

beforeAll(() => {
    services = createJpipeServices(EmptyFileSystem);
    parse = parseHelper<Unit>(services.Jpipe);
});

const CURSOR = '<|>';

const TEMPLATE = `template T {
    @support a is "A"
    strategy s is "S"
    conclusion c is "C"
    a supports s
    s supports c
}
`;

interface Completed {
    readonly items: CompletionItem[];
    readonly document: LangiumDocument<Unit>;
    readonly text: string;
}

async function completeAt(input: string, documentUri?: string): Promise<Completed> {
    const offset = input.indexOf(CURSOR);
    const text = input.replace(CURSOR, '');
    const document = await parse(text, documentUri ? { documentUri } : {});
    const list = await services.Jpipe.lsp.CompletionProvider!.getCompletion(document, {
        textDocument: { uri: document.uri.toString() },
        position: document.textDocument.positionAt(offset)
    });
    return { items: list?.items ?? [], document, text };
}

/** The text after accepting `item`, its snippet's tab stops left at their defaults. */
function accept({ document, text }: Completed, item: CompletionItem): string {
    const edit = item.textEdit as TextEdit;
    expect(edit?.range, `'${item.label}' carries no single-range edit`).toBeDefined();
    // VS Code refuses a completion edit spanning lines or not containing the cursor.
    expect(edit.range.start.line).toBe(edit.range.end.line);
    const newText = item.insertTextFormat === InsertTextFormat.Snippet
        ? edit.newText.replaceAll(/\$\{\d+:([^}]*)\}/g, '$1').replaceAll(/\$\{?\d+\}?/g, '')
        : edit.newText;
    return TextDocument.applyEdits(
        TextDocument.create(document.uri.toString(), 'jpipe', 0, text),
        [{ range: edit.range, newText }, ...(item.additionalTextEdits ?? [])]
    );
}

function snippetNamed(items: readonly CompletionItem[], label: string): CompletionItem | undefined {
    return items.find(item => item.label === label && item.kind === CompletionItemKind.Snippet);
}

const isSkeletonBody = (item: CompletionItem) => typeof item.label === 'string' && item.label.endsWith('→ strategy → conclusion');

/** A model that builds and that nothing is reported on: what a skeleton must start as. */
async function expectClean(text: string): Promise<void> {
    const document = await parse(text, { validation: true });
    expect(document.parseResult.parserErrors.map(error => error.message), text).toEqual([]);
    expect((document.diagnostics ?? []).map(d => d.message), text).toEqual([]);
}

/** As `expectClean`, for text whose labels are left empty: those may be reported, nothing else. */
async function expectBuilds(text: string): Promise<void> {
    const document = await parse(text, { validation: true });
    expect(document.parseResult.parserErrors.map(error => error.message), text).toEqual([]);
    expect((document.diagnostics ?? []).filter(d => d.data?.code !== 'no-empty-label').map(d => d.message), text).toEqual([]);
}

describe('the skeleton', () => {

    test.each(['justification', 'template'] as const)('of a %s builds, with nothing reported', async kind => {
        await expectClean(modelSkeleton(kind, 'Release', { id: (_i, stem) => stem, label: (_i, word) => word }));
    });

    test.each(['justification', 'template'] as const)('of a %s builds with its labels left empty', async kind => {
        await expectBuilds(modelSkeleton(kind, 'Release', UNLABELLED_TEXT));
    });

    test('mirrors each id into the relations under one tab stop, numbered from the one asked', () => {
        expect(skeletonBody('justification', SNIPPET_TEXT, 2)).toEqual([
            'evidence   ${2:e} is "${3:Evidence}"',
            'strategy   ${4:s} is "${5:Strategy}"',
            'conclusion ${6:c} is "${7:Conclusion}"',
            '${2:e} supports ${4:s}',
            '${4:s} supports ${6:c}'
        ]);
    });
});

describe('a model name for a file', () => {

    test.each([
        ['file:///w/release-signoff.jd', 'ReleaseSignoff'],
        ['/w/release_v2.jd', 'ReleaseV2'],
        ['Untitled-1', 'Untitled1'],
        ['C:\\models\\qa.jd', 'Qa']
    ])('%s is %s', (file, name) => {
        expect(modelNameFor(file, 'justification')).toBe(name);
    });

    // An id may start with a digit, but a keyword is lower case: a capital first keeps the name
    // from ever being read as one.
    test('starts with a capital, falling back on the kind', () => {
        expect(modelNameFor('/w/2024-audit.jd', 'justification')).toBe('Justification2024Audit');
        expect(modelNameFor('/w/---.jd', 'template')).toBe('Template');
    });

    test('is not one already taken', () => {
        expect(modelNameFor('/w/qa.jd', 'justification', ['Qa', 'Qa2'])).toBe('Qa3');
    });
});

describe('completing a model in an empty file', () => {

    test('offers a justification and a template to start from, beside the keywords', async () => {
        const { items } = await completeAt(CURSOR);
        expect(snippetNamed(items, 'justification')).toBeDefined();
        expect(snippetNamed(items, 'template')).toBeDefined();
        expect(items.some(item => item.label === 'justification' && item.kind === CompletionItemKind.Keyword)).toBe(true);
    });

    test.each(['justification', 'template'])('the %s it writes builds, with nothing reported', async label => {
        const completed = await completeAt(CURSOR);
        await expectClean(accept(completed, snippetNamed(completed.items, label)!));
    });

    test('names the model after the file', async () => {
        const completed = await completeAt(CURSOR, 'file:///w/release-signoff.jd');
        const item = snippetNamed(completed.items, 'justification')!;
        expect(item.textEdit && 'newText' in item.textEdit ? item.textEdit.newText : '').toMatch(/^justification \$\{1:ReleaseSignoff\} \{\n/);
        expect(accept(completed, item)).toMatch(/^justification ReleaseSignoff \{\n {4}evidence {3}e is "Evidence"\n/);
    });

    // The keywords are filtered by what is typed before this sees them: `temp` leaves `template`.
    test('offers the template while `temp` is typed', async () => {
        const completed = await completeAt(`temp${CURSOR}`);
        expect(accept(completed, snippetNamed(completed.items, 'template')!)).toMatch(/^template \w+ \{\n/);
    });

    test('replaces the keyword being typed', async () => {
        const completed = await completeAt(`just${CURSOR}`);
        expect(accept(completed, snippetNamed(completed.items, 'justification')!)).toMatch(/^justification \w+ \{\n/);
    });

    test('is offered after another model too, under a name not taken', async () => {
        const completed = await completeAt(`justification Qa {\n    conclusion c is "C"\n}\n\n${CURSOR}`, 'file:///w/qa.jd');
        const after = accept(completed, snippetNamed(completed.items, 'justification')!);
        expect(after).toContain('\njustification Qa2 {\n');
    });

    test('is not offered after text it would leave in front of the model', async () => {
        const { items } = await completeAt(`my-ju${CURSOR}`);
        expect(snippetNamed(items, 'justification')).toBeUndefined();
    });

    // The compiler compares every model the build reads, a loaded file's included.
    test('is named apart from the models of the files it loads', async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'jpipe-skeleton-'));
        try {
            fs.writeFileSync(path.join(folder, 'lib.jd'), 'justification Foo {\n    conclusion c is "C"\n}\n');
            const completed = await completeAt(`load "./lib.jd"\n\n${CURSOR}`, pathToFileURL(path.join(folder, 'foo.jd')).toString());
            expect(accept(completed, snippetNamed(completed.items, 'justification')!)).toContain('\njustification Foo2 {\n');
        } finally {
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });

    test('is not offered inside a body', async () => {
        const { items } = await completeAt(`justification J {\n    evidence e is "E"\n    ${CURSOR}\n}`);
        expect(snippetNamed(items, 'justification')).toBeUndefined();
        expect(items.filter(isSkeletonBody)).toEqual([]);
    });
});

describe('completing an empty body', () => {

    const MINIMAL = [
        '    evidence   e is "Evidence"',
        '    strategy   s is "Strategy"',
        '    conclusion c is "Conclusion"',
        '    e supports s',
        '    s supports c'
    ].join('\n');

    test.each([
        ['on its own line', `justification J {\n    ${CURSOR}\n}`],
        ['at the start of an empty line', `justification J {\n${CURSOR}\n}`],
        ['between braces on one line', `justification J {${CURSOR}}`],
        ['while a keyword is typed', `justification J {\n    ev${CURSOR}\n}`]
    ])('offers the minimal argument %s, written as the formatter lays it out', async (_where, input) => {
        const completed = await completeAt(input);
        const item = completed.items.find(isSkeletonBody);
        expect(item?.label).toBe('evidence → strategy → conclusion');
        const after = accept(completed, item!);
        expect(after).toBe(`justification J {\n${MINIMAL}\n}`);
        await expectClean(after);
    });

    // No blank is left trailing after `{`: the skeleton is laid out as the formatter lays it out.
    test('offers it between spaced braces too, leaving no trailing blank', async () => {
        const completed = await completeAt(`justification J {  ${CURSOR}  }`);
        const after = accept(completed, completed.items.find(isSkeletonBody)!);
        expect(after).toBe(`justification J {\n${MINIMAL}\n}`);
    });

    // A model whose header has no brace yet must not take the next model's for its own.
    test('belongs to the model whose braces they are, not to one still without any', async () => {
        const { items } = await completeAt(`${TEMPLATE}justification A implements T\ntemplate B {\n    ${CURSOR}\n}`);
        expect(items.find(isSkeletonBody)?.label).toBe('@support → strategy → conclusion');
        expect(items.map(item => item.label)).not.toContain('evidence T:a');
    });

    // Its label starts with a keyword: typing `evidence` then Enter must give the keyword.
    test('sorts after the keywords, and is not preselected', async () => {
        const { items } = await completeAt(`justification J {\n    evidence${CURSOR}\n}`);
        const skeleton = items.find(isSkeletonBody)!;
        const keyword = items.find(item => item.label === 'evidence' && item.kind === CompletionItemKind.Keyword)!;
        expect(skeleton.preselect).toBeFalsy();
        expect((skeleton.sortText ?? String(skeleton.label)) > (keyword.sortText ?? String(keyword.label))).toBe(true);
    });

    test('keeps the indentation of a model that is itself indented', async () => {
        const completed = await completeAt(`  justification J {${CURSOR}}`);
        const after = accept(completed, completed.items.find(isSkeletonBody)!);
        expect(after).toBe(`  justification J {\n${MINIMAL.replaceAll(/^/gm, '  ')}\n  }`);
    });

    test('keeps a comment left in the body', async () => {
        const completed = await completeAt(`justification J {\n    // the release argument\n    ${CURSOR}\n}`);
        const after = accept(completed, completed.items.find(isSkeletonBody)!);
        expect(after).toBe(`justification J {\n    // the release argument\n${MINIMAL}\n}`);
    });

    // Whatever is inserted there would be part of the comment, and the model would stay empty.
    test.each([
        ['a block comment', `justification J {\n    /* to do\n    ${CURSOR}\n    */\n}`],
        ['the end of a line comment', `justification J {\n    // to do ${CURSOR}\n}`]
    ])('is not offered inside %s', async (_where, input) => {
        const { items } = await completeAt(input);
        expect(items.filter(isSkeletonBody)).toEqual([]);
    });

    // Comments may sit between a header's words; a brace in one is not the body's.
    test('finds the body after a comment holding a brace in the header', async () => {
        const completed = await completeAt(`justification J /* { */ {\n    ${CURSOR}\n}`);
        const after = accept(completed, completed.items.find(isSkeletonBody)!);
        expect(after).toBe(`justification J /* { */ {\n${MINIMAL}\n}`);
    });

    test('offers a template an @support where the evidence would be', async () => {
        const completed = await completeAt(`template T {\n    ${CURSOR}\n}`);
        const item = completed.items.find(isSkeletonBody);
        expect(item?.label).toBe('@support → strategy → conclusion');
        await expectClean(accept(completed, item!));
    });

    test('is not offered once the body holds something', async () => {
        const { items } = await completeAt(`justification J {\n    evidence e is "E"\n    ${CURSOR}\n}`);
        expect(items.filter(isSkeletonBody)).toEqual([]);
    });

    test('is not offered in the config block of a composition', async () => {
        const { items } = await completeAt(`justification A { conclusion c is "C" }\njustification B { conclusion c is "C" }\njustification K is assemble(A, B) {${CURSOR}}`);
        expect(items.filter(isSkeletonBody)).toEqual([]);
    });
});

describe('completing the empty body of a justification implementing a template', () => {

    // An empty body does not parse, so there is no body node to start from: the overrides used to
    // be offered only once something else had been written first.
    test.each([
        ['on its own line', `${TEMPLATE}justification J implements T {\n    ${CURSOR}\n}`],
        ['between braces on one line', `${TEMPLATE}justification J implements T {${CURSOR}}`]
    ])('offers the overrides the template asks for, %s', async (_where, input) => {
        const completed = await completeAt(input);
        const item = completed.items.find(each => each.label === 'evidence T:a');
        expect(item, completed.items.map(each => each.label).join(', ')).toBeDefined();
        const after = accept(completed, item!);
        expect(after).toBe(`${TEMPLATE}justification J implements T {\n    evidence T:a is "A"\n}`);
        await expectClean(after);
    });

    // Its conclusion is the template's, so a minimal argument of its own would be wrong.
    test('does not offer the minimal argument', async () => {
        const { items } = await completeAt(`${TEMPLATE}justification J implements T {\n    ${CURSOR}\n}`);
        expect(items.filter(isSkeletonBody)).toEqual([]);
    });
});
