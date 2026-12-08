/**
 * A jPipe editor that is not saved yet: an Untitled editor, `untitled:Untitled-1`.
 *
 * The language server reads such a document like any other, so it can be completed and checked
 * while the model is being started. What it does not have is a folder. Its URI still has an
 * `fsPath`, `/Untitled-1`, whose folder would be the root of the disk, and these tests hold that
 * nothing reads from there: a relative `load` is reported as waiting for the file to be saved, a
 * pattern is never expanded from the root, and no fix or completion writes a path relative to it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { EmptyFileSystem, type LangiumDocument } from 'langium';
import { parseHelper } from 'langium/test';
import type { CodeAction } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { JpipeDocumentUpdateHandler, createJpipeServices, issueCodeOf, type Unit } from 'jpipe-language';
import { folderOf } from '../src/jpipe-utils.js';

let services: ReturnType<typeof createJpipeServices>;
let parse: ReturnType<typeof parseHelper<Unit>>;
let tmp: string;
let untitled = 0;

beforeAll(() => {
    services = createJpipeServices(EmptyFileSystem);
    parse = parseHelper<Unit>(services.Jpipe);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jpipe-unsaved-'));
});

afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * A fresh Untitled document, validated.
 *
 * Registered as the client opens it, with its language: an Untitled URI has no extension, and the
 * language id is how the server knows the document is jPipe.
 */
function parseUnsaved(text: string): Promise<LangiumDocument<Unit>> {
    untitled++;
    const documentUri = `untitled:Untitled-${untitled}`;
    services.shared.workspace.TextDocuments!.set(TextDocument.create(documentUri, 'jpipe', 1, text));
    return parse(text, { documentUri, validation: true });
}

const MODEL = 'justification J {\n    evidence e is "E"\n    strategy s is "S"\n    conclusion c is "C"\n    e supports s\n    s supports c\n}\n';

const loadProblems = (document: LangiumDocument) =>
    (document.diagnostics ?? []).filter(d => String(issueCodeOf(d) ?? '').startsWith('load-'));

async function quickFixTitles(document: LangiumDocument): Promise<string[]> {
    const end = document.textDocument.positionAt(document.textDocument.getText().length);
    const actions = await services.Jpipe.lsp.CodeActionProvider!.getCodeActions(document, {
        textDocument: { uri: document.uri.toString() },
        range: { start: { line: 0, character: 0 }, end },
        context: { diagnostics: document.diagnostics ?? [] }
    });
    return (actions ?? []).filter((action): action is CodeAction => 'title' in action).map(action => action.title);
}

describe('the folder of a document', () => {

    test('is the folder of a file on disk', () => {
        expect(folderOf('file:///w/models/a.jd')).toBe(path.dirname(path.normalize('/w/models/a.jd')));
    });

    test('is none for a document not saved yet', () => {
        expect(folderOf('untitled:Untitled-1')).toBeUndefined();
    });
});

describe('a load in a document not saved yet', () => {

    test.each(['lib.jd', './lib/t.jd', '../shared/t.jd'])('of the relative path %s waits for the file to be saved', async loadPath => {
        const document = await parseUnsaved(`load "${loadPath}"\n${MODEL}`);
        expect(loadProblems(document).map(d => [issueCodeOf(d), d.message])).toEqual([
            ['load-unresolved', `Cannot resolve load path '${loadPath}' before this file is saved: a load is read from the file's folder.`]
        ]);
    });

    // Expanded from `/Untitled-1`'s folder, `**.jd` would walk the whole disk.
    test('of a relative pattern is never expanded from the root of the disk', async () => {
        const document = await parseUnsaved(`load "**.jd"\n${MODEL}`);
        expect(loadProblems(document).map(d => d.message)).toEqual([
            "Cannot resolve load path '**.jd' before this file is saved: a load is read from the file's folder."
        ]);
        expect(services.Jpipe.references.JpipeImportService.expandLoadPath('**.jd', document)).toEqual([]);
    });

    test('of an absolute path resolves, as in a saved file', async () => {
        const library = path.join(tmp, 'library.jd');
        fs.writeFileSync(library, 'template T {\n    @support a is "A"\n    strategy s is "S"\n    conclusion c is "C"\n    a supports s\n    s supports c\n}\n');
        const written = library.replaceAll('\\', '/');
        const document = await parseUnsaved(`load "${written}"\njustification J implements T {\n    evidence T:a is "A"\n}\n`);
        expect(loadProblems(document)).toEqual([]);
        expect((document.diagnostics ?? []).filter(d => d.severity === 1).map(d => d.message)).toEqual([]);
    });

    // Malformed wherever it points: reported as such, not as waiting for a save that would not fix it.
    test('of a malformed relative pattern is reported as malformed', async () => {
        const document = await parseUnsaved(`load "models/[a.jd"\n${MODEL}`);
        expect(loadProblems(document).map(d => issueCodeOf(d))).toEqual(['load-malformed-pattern']);
    });

    test('is offered removal, never a path relative to the root of the disk', async () => {
        const document = await parseUnsaved(`load "lib.jd"\n${MODEL}`);
        const titles = await quickFixTitles(document);
        expect(titles).toContain("Remove load 'lib.jd'");
        expect(titles.filter(title => title.startsWith('Change to'))).toEqual([]);
    });

    test('is not described on hover as matching nothing, nor relinked on every change', async () => {
        const document = await parseUnsaved(`load "**.jd"\n${MODEL}`);
        const hover = await services.Jpipe.lsp.HoverProvider!.getHoverContent(document, {
            textDocument: { uri: document.uri.toString() },
            position: { line: 0, character: 7 }
        });
        expect(hover).toBeUndefined();
        const changed = new Set([pathToFileURL(path.join(tmp, 'other.jd')).toString()]);
        expect(services.Jpipe.references.JpipeImportService.loadsAnyOf(document.parseResult.value, document, changed)).toBe(false);
    });

    test('is not completed from the root of the disk', async () => {
        const text = 'load "';
        const document = await parseUnsaved(text);
        const list = await services.Jpipe.lsp.CompletionProvider!.getCompletion(document, {
            textDocument: { uri: document.uri.toString() },
            position: document.textDocument.positionAt(text.length)
        });
        expect(list?.items ?? []).toEqual([]);
    });
});

describe('starting a model in a document not saved yet', () => {

    test('is completed, under a name taken from the editor', async () => {
        const document = await parseUnsaved('');
        const list = await services.Jpipe.lsp.CompletionProvider!.getCompletion(document, {
            textDocument: { uri: document.uri.toString() },
            position: { line: 0, character: 0 }
        });
        const item = list?.items.find(each => each.label === 'justification' && each.labelDetails?.detail?.includes('{'));
        expect(item?.labelDetails?.detail).toBe(` Untitled${untitled} { … }`);
    });

    test('is offered as a quick fix', async () => {
        const document = await parseUnsaved('');
        expect(await quickFixTitles(document)).toEqual([
            `Add justification 'Untitled${untitled}'`,
            `Add template 'Untitled${untitled}'`
        ]);
    });
});

describe('closing an editor', () => {

    // An Untitled editor is gone once closed: kept, its models would stay among the workspace's
    // for the rest of the session, offered as templates to implement.
    test('forgets a document that was never saved', () => {
        const handler = services.shared.lsp.DocumentUpdateHandler;
        expect(handler).toBeInstanceOf(JpipeDocumentUpdateHandler);
        const fire = vi.spyOn(handler as unknown as { fireDocumentUpdate: (changed: unknown[], deleted: unknown[]) => void }, 'fireDocumentUpdate')
            .mockImplementation(() => undefined);
        handler.didCloseDocument!({ document: TextDocument.create('untitled:Untitled-9', 'jpipe', 1, '') });
        expect(fire).toHaveBeenCalledOnce();
        expect(fire.mock.calls[0][0]).toEqual([]);
        expect(String(fire.mock.calls[0][1])).toBe('untitled:Untitled-9');
        fire.mockRestore();
    });

    test('keeps a file, which other files may still load', () => {
        const handler = services.shared.lsp.DocumentUpdateHandler;
        const fire = vi.spyOn(handler as unknown as { fireDocumentUpdate: (changed: unknown[], deleted: unknown[]) => void }, 'fireDocumentUpdate')
            .mockImplementation(() => undefined);
        handler.didCloseDocument!({ document: TextDocument.create('file:///w/a.jd', 'jpipe', 1, '') });
        expect(fire).not.toHaveBeenCalled();
        fire.mockRestore();
    });
});

describe('a model in a document not saved yet, seen from a file', () => {

    // An Untitled editor may be named like a file, `untitled:/w/draft.jd`, and still be no file.
    test('is not offered as a file to load, even when named like one', async () => {
        const draft = 'untitled:/w/draft.jd';
        services.shared.workspace.TextDocuments!.set(TextDocument.create(draft, 'jpipe', 1, MODEL));
        await parse(MODEL, { documentUri: draft });
        const text = 'load "';
        const document = await parse(text, { documentUri: 'file:///w/app.jd' });
        const list = await services.Jpipe.lsp.CompletionProvider!.getCompletion(document, {
            textDocument: { uri: document.uri.toString() },
            position: document.textDocument.positionAt(text.length)
        });
        expect((list?.items ?? []).map(item => item.label)).not.toContain('./draft.jd');
    });

    test('is not offered as a template to implement, since it cannot be loaded', async () => {
        await parseUnsaved('template Draft {\n    @support a is "A"\n    strategy s is "S"\n    conclusion c is "C"\n    a supports s\n    s supports c\n}\n');
        const text = 'justification J implements ';
        const document = await parse(text);
        const list = await services.Jpipe.lsp.CompletionProvider!.getCompletion(document, {
            textDocument: { uri: document.uri.toString() },
            position: document.textDocument.positionAt(text.length)
        });
        expect((list?.items ?? []).map(item => item.label)).not.toContain('Draft');
    });
});
