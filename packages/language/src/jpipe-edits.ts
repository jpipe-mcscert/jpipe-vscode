/**
 * Building the text edits that jPipe features apply.
 *
 * Pure functions over a document — no services, no `CompletionContext` — because the same edit
 * has to be reachable from a completion item and from a code action. Anything that needs to know
 * *whether* to offer an edit stays with its caller; this file only knows how to write one.
 */
import * as path from 'node:path';
import { type CstNode, type LangiumDocument } from 'langium';
import { Position, type Range, type TextEdit } from 'vscode-languageserver';
import type { Justification, Template, Unit } from './generated/ast.js';

// ── load paths ───────────────────────────────────────────────────────────────────────────────

/**
 * The path to write in a `load`, relative to the file declaring it, `./`- or `../`-led. A file on
 * another Windows drive has no relative path: it is written in full, `d:/lib/t.jd`, as
 * `path.relative` gives it back, never `./d:/lib/t.jd`. `paths` is the platform's path module,
 * passed only by tests.
 */
export function relativeLoadPath(
    sourcePath: string,
    targetPath: string,
    paths: Pick<typeof path, 'relative' | 'dirname' | 'isAbsolute'> = path
): string {
    const relative = paths.relative(paths.dirname(sourcePath), targetPath);
    const written = relative.replaceAll('\\', '/');
    if (paths.isAbsolute(relative)) return written;
    return written.startsWith('../') ? written : `./${written}`;
}

/** Whether a load path is absolute, `/lib/t.jd` or `d:/lib/t.jd`, so that no `./` goes in front. */
function isWrittenInFull(loadPath: string): boolean {
    return loadPath.startsWith('/') || /^[a-zA-Z]:\//.test(loadPath);
}

/**
 * Reduces a load path to the form two paths can be compared in: no surrounding quotes, no
 * leading `./`, forward slashes throughout.
 */
export function normalizeLoadPath(filePath: string): string {
    return filePath
        .replaceAll(/^["']|["']$/g, '')
        .replaceAll(/^\.\//g, '')
        .replaceAll('\\', '/')
        // A Windows drive is one drive in either case: `D:/lib` is `d:/lib`.
        .replace(/^([A-Z]):\//, (_, drive: string) => `${drive.toLowerCase()}:/`);
}

/**
 * Whether the unit already loads the given path under the given alias.
 *
 * The alias is part of the question, not a detail: a reference written `lib:alpha` resolves only
 * through a load aliased `as lib`, so a plain load of the same file does not satisfy it — and the
 * two are legitimately different bindings of one file.
 */
export function isLoaded(unit: Unit, relativePath: string, namespace?: string): boolean {
    const wanted = normalizeLoadPath(relativePath);
    // A load whose quote is not closed yet has no path, and loads nothing.
    return unit.imports.some(load => load.path !== undefined
        && normalizeLoadPath(load.path) === wanted && (load.namespace ?? undefined) === namespace);
}

/** Where a new `load` belongs, and what must follow it to keep the file readable. */
export interface LoadInsertion {
    /** Zero-based line to insert at, before whatever currently occupies it. */
    readonly line: number;
    /** Trailing newlines: one inside an existing block of loads, two to open one. */
    readonly suffix: string;
}

/**
 * Decides where a `load` should go: after the last existing one, otherwise above the first
 * declaration.
 *
 * Anchored on the CST rather than on scanning lines for `load `. A rule's CST node begins at its
 * first non-hidden token and a leading comment is reached as a preceding *sibling*, never as part
 * of the node — so the first declaration's offset already sits below any banner comment, and the
 * `load` cannot land above one.
 */
export function findLoadInsertion(document: LangiumDocument<Unit>): LoadInsertion {
    const unit = document.parseResult.value;

    const lastLoad = unit.imports.at(-1)?.$cstNode;
    if (lastLoad) {
        return { line: document.textDocument.positionAt(lastLoad.end).line + 1, suffix: '\n' };
    }

    const firstDeclaration = unit.body[0]?.$cstNode;
    const line = firstDeclaration
        ? document.textDocument.positionAt(firstDeclaration.offset).line
        : 0;
    return { line, suffix: '\n\n' };
}

/**
 * The edit that adds a `load` for `relativePath`, or `undefined` if the file already loads it.
 */
export function createLoadEdit(
    document: LangiumDocument<Unit>,
    relativePath: string,
    namespace?: string
): TextEdit[] | undefined {
    const unit = document.parseResult.value;
    if (!unit || isLoaded(unit, relativePath, namespace)) return undefined;

    const { line, suffix } = findLoadInsertion(document);
    const finalPath = relativePath.startsWith('../') || isWrittenInFull(relativePath)
        ? relativePath
        : `./${normalizeLoadPath(relativePath)}`;
    const alias = namespace ? ` as ${namespace}` : '';

    return [{
        range: { start: Position.create(line, 0), end: Position.create(line, 0) },
        newText: `load "${finalPath}"${alias}${suffix}`
    }];
}

/**
 * Where new lines go: immediately *after* this position, each on its own line.
 *
 * An anchor rather than a line number, because "the line after the last declaration" is not
 * always a line that exists. A model still being typed often ends `s supports c }` with no
 * newline after it, and asking for the line beyond that produced an edit outside the document —
 * which the editor rejects with a popup rather than ignoring. Anchoring to a position that
 * definitely exists cannot run off the end, and keeps the insertion inside the braces.
 */
export interface BodyInsertion {
    readonly position: Position;
    readonly indent: string;
}

/** The edit writing `lines` at an insertion point. */
export function insertAfterEdit(insertion: BodyInsertion, lines: readonly string[]): TextEdit {
    return {
        range: { start: insertion.position, end: insertion.position },
        newText: lines.map(line => `\n${insertion.indent}${line}`).join('')
    };
}

/** The point just inside a model's opening brace, for a body with nothing to sit after. */
function insideOpeningBrace(
    document: LangiumDocument<Unit>,
    model: Justification | Template
): BodyInsertion | undefined {
    const modelNode = model.$cstNode;
    if (!modelNode) return undefined;
    const open = openingBrace(document.textDocument.getText(), modelNode.offset);
    if (open < 0) return undefined;
    const position = document.textDocument.positionAt(open + 1);
    return { position, indent: `${indentationOf(document, position.line)}    ` };
}

/**
 * Decides where a new element declaration goes inside a justification or template: after the last
 * declaration already there, and before the relations.
 *
 * jPipe models conventionally read as a block of declarations followed by a block of
 * `x supports y` lines, and an element inserted among the relations reads as a mistake even
 * though it parses. Where a file has only relations, the declaration goes above them for the same
 * reason.
 */
export function findElementInsertion(
    document: LangiumDocument<Unit>,
    model: Justification | Template
): BodyInsertion | undefined {
    const lastElement = model.contents?.body.at(-1)?.$cstNode;
    if (lastElement) {
        return {
            position: lastElement.range.end,
            indent: indentationOf(document, lastElement.range.start.line)
        };
    }
    // Nothing to sit after — a body of relations only, or none at all.
    return insideOpeningBrace(document, model);
}

/**
 * Where a new relation belongs: after the relations already there, else after the declarations,
 * so the two blocks stay apart the way models are conventionally written.
 */
export function findRelationInsertion(
    document: LangiumDocument<Unit>,
    model: Justification | Template
): BodyInsertion | undefined {
    const lastRelation = model.contents?.rels.at(-1)?.$cstNode;
    if (lastRelation) {
        return {
            position: lastRelation.range.end,
            indent: indentationOf(document, lastRelation.range.start.line)
        };
    }
    return findElementInsertion(document, model);
}

/**
 * One edit adding declarations to a model, wherever its body currently stands.
 *
 * Handles the case `findElementInsertion` cannot: a model whose body is empty. `{ }` does not
 * parse — a body needs at least one member — so a justification just pointed at a template sits
 * in exactly that state, with the override it is missing being the very thing that would make it
 * parse again. Declining to write it there would withhold the fix at the one moment it is most
 * wanted.
 *
 * Returns `undefined` only when the model has no braces to write into at all.
 */
export function insertDeclarationsEdit(
    document: LangiumDocument<Unit>,
    model: Justification | Template,
    declarations: readonly string[]
): TextEdit | undefined {
    if (declarations.length === 0) return undefined;

    const existing = model.contents ? findElementInsertion(document, model) : undefined;
    if (existing) {
        return insertAfterEdit(existing, declarations);
    }

    // No body: write inside the braces, opening the block out onto its own lines.
    const modelNode = model.$cstNode;
    if (!modelNode) return undefined;
    const text = document.textDocument.getText();
    const open = openingBrace(text, modelNode.offset);
    const close = text.lastIndexOf('}', modelNode.end);
    if (open < 0 || close < open) return undefined;

    const outer = indentationOf(document, document.textDocument.positionAt(open).line);
    const inner = `${outer}    `;
    const body = declarations.map(line => `\n${inner}${line}`).join('');

    // Replaces whatever sits between the braces — whitespace, or a comment left where the
    // declarations should go, which stays below them.
    const between = text.slice(open + 1, close);
    const kept = between.trim().length > 0 ? `\n${inner}${between.trim()}` : '';
    return {
        range: {
            start: document.textDocument.positionAt(open + 1),
            end: document.textDocument.positionAt(close)
        },
        newText: `${body}${kept}\n${outer}`
    };
}

// ── empty bodies ─────────────────────────────────────────────────────────────────────────────

/** A model whose body holds nothing yet, with the offsets of its two braces. */
export interface EmptyBody {
    readonly model: Justification | Template;
    readonly open: number;
    readonly close: number;
}

/** What may be typed in an empty body before it holds anything: a keyword or an id, partly. */
const TYPED = /[\w@-]/;

/**
 * The offset of the `}` closing a body that holds nothing but blanks, comments and, if `cursor`
 * is given, the one word being typed there; `undefined` for a body with anything else in it, or
 * one not closed yet.
 */
function blankBodyEnd(text: string, open: number, cursor?: number): number | undefined {
    let at = open + 1;
    while (at < text.length) {
        const comment = afterComment(text, at);
        if (comment < 0 || (comment > at && holdsCursor(text, at, comment, cursor))) return undefined;
        if (comment > at) {
            at = comment;
        } else if (text[at] === '}') {
            return at;
        } else if (/\s/.test(text[at])) {
            at++;
        } else {
            const word = afterTypedWord(text, at, cursor);
            if (word < 0) return undefined;
            at = word;
        }
    }
    return undefined;
}

/**
 * The offset of the `{` opening the body of the model declared from `from`, before `before`, or
 * `-1`: the first brace that is not in a comment, since comments may sit between a header's words.
 */
export function openingBrace(text: string, from: number, before = text.length): number {
    let at = from;
    while (at < before) {
        const comment = afterComment(text, at);
        if (comment < 0) return -1;
        if (comment > at) {
            at = comment;
        } else if (text[at] === '{') {
            return at;
        } else {
            at++;
        }
    }
    return -1;
}

/**
 * Whether the cursor is in the comment from `start` to `end`, where whatever is inserted would be
 * part of the comment: a line comment holds the end of its line, a block comment ends before its
 * closing delimiter.
 */
function holdsCursor(text: string, start: number, end: number, cursor: number | undefined): boolean {
    if (cursor === undefined || cursor <= start) return false;
    return text.startsWith('//', start) ? cursor <= end : cursor < end;
}

/** Where a comment starting at `at` ends: `at` itself when none starts there, `-1` when it never ends. */
function afterComment(text: string, at: number): number {
    if (text.startsWith('//', at)) return text.indexOf('\n', at);
    if (!text.startsWith('/*', at)) return at;
    const end = text.indexOf('*/', at + 2);
    return end < 0 ? -1 : end + 2;
}

/** Where the word starting at `at` ends, if it is the one being typed at `cursor`; `-1` otherwise. */
function afterTypedWord(text: string, at: number, cursor: number | undefined): number {
    if (cursor === undefined || !TYPED.test(text[at])) return -1;
    let end = at;
    while (end < text.length && TYPED.test(text[end])) end++;
    return cursor >= at && cursor <= end ? end : -1;
}

/**
 * The model whose empty body `offset` is in, if any.
 *
 * Read from the text, because the AST cannot say: the grammar requires a body to hold something,
 * so `{ }` does not parse, and what error recovery leaves of a body while its first word is being
 * typed is not something to rely on. The model itself is still found, since its header parsed.
 * A model built by an operator is never one: its braces hold a config block.
 */
export function emptyBodyAt(document: LangiumDocument<Unit>, offset: number): EmptyBody | undefined {
    const text = document.textDocument.getText();
    const unit = document.parseResult.value;
    // Where each declaration starts: a model's brace comes before the next one does, or the model
    // has none yet, and the next model's must not be taken for it.
    const starts = [...unit.body, ...unit.imports]
        .flatMap(node => node.$cstNode ? [node.$cstNode.offset] : [])
        .sort((a, b) => a - b);
    for (const model of unit.body) {
        const node = model.$cstNode;
        if (!node || model.composition || offset <= node.offset) continue;
        const next = starts.find(start => start > node.offset) ?? text.length;
        const open = openingBrace(text, node.offset, next);
        if (open < 0 || open >= next || offset <= open) continue;
        const close = blankBodyEnd(text, open, offset);
        if (close !== undefined && offset <= close) return { model, open, close };
    }
    return undefined;
}

/**
 * The completion edit writing `lines` into an empty body, from the cursor.
 *
 * A completion's edit has to stay on the cursor's line, as VS Code requires, so it replaces only
 * the word being typed and carries the line breaks in its text: one after `{` when the cursor is
 * on the brace's line, and one before `}` when the brace is on the cursor's. The lines take the
 * indentation the cursor's line already has, or one level inside the model's otherwise. Apply it
 * as it is (`InsertTextMode.asIs`): the indentation is already written.
 */
export function emptyBodyEdit(
    document: LangiumDocument<Unit>,
    body: EmptyBody,
    position: Position,
    lines: readonly string[]
): TextEdit {
    const text = document.textDocument.getText();
    const at = document.textDocument;
    const offset = at.offsetAt(position);

    let start = offset;
    while (start > body.open + 1 && TYPED.test(text[start - 1])) start--;
    let end = offset;
    while (end < body.close && TYPED.test(text[end])) end++;

    const line = position.line;
    const openLine = at.positionAt(body.open).line;
    const outer = indentationOf(document, openLine);
    const before = text.slice(at.offsetAt(Position.create(line, 0)), start);
    const ownLine = line !== openLine && /^[ \t]*$/.test(before);
    const inner = ownLine && before.length > 0 ? before : `${outer}    `;
    // On the brace's line, the blanks between the brace and the cursor go too, or they would be
    // left trailing after `{`. VS Code skips leading blanks when it filters, so the list is the same.
    if (!ownLine && /^[ \t]*$/.test(text.slice(body.open + 1, start))) start = body.open + 1;

    // The first line goes where the cursor is: after the indentation already typed, or on a line
    // of its own, opened after `{`, or indented here.
    let lead = `\n${inner}`;
    if (ownLine) lead = before.length > 0 ? '' : inner;
    const separator = `\n${inner}`;
    let newText = lead + lines.join(separator);
    if (at.positionAt(body.close).line === line && /^[ \t]*$/.test(text.slice(end, body.close))) {
        end = body.close;
        newText += `\n${outer}`;
    }
    return { range: { start: at.positionAt(start), end: at.positionAt(end) }, newText };
}

// ── generic edits ────────────────────────────────────────────────────────────────────────────

/** The range a CST node spans. */
export function rangeOfCstNode(node: CstNode): Range {
    return node.range;
}

/** Replaces the whole word around `position`, so a partially typed token is consumed. */
export function wordReplaceEdit(document: LangiumDocument, position: Position, newText: string): TextEdit {
    const line = document.textDocument.getText().split('\n')[position.line] ?? '';

    let startCol = position.character;
    while (startCol > 0 && /\w/.test(line[startCol - 1])) startCol--;

    let endCol = position.character;
    while (endCol < line.length && /\w/.test(line[endCol])) endCol++;

    return {
        range: {
            start: { line: position.line, character: startCol },
            end: { line: position.line, character: endCol }
        },
        newText
    };
}

/** The leading whitespace of the given line, for matching a file's own indentation. */
export function indentationOf(document: LangiumDocument, line: number): string {
    const text = document.textDocument.getText().split('\n')[line] ?? '';
    return /^[ \t]*/.exec(text)?.[0] ?? '';
}

/** Inserts whole lines at `atLine`, each carrying `indent`. */
export function insertLinesEdit(atLine: number, lines: readonly string[], indent: string): TextEdit {
    return {
        range: { start: Position.create(atLine, 0), end: Position.create(atLine, 0) },
        newText: lines.map(line => `${indent}${line}\n`).join('')
    };
}

/**
 * Deletes whole lines, including the newline that ends the last one.
 *
 * Falls back to deleting to the end of the last line when the document does not end in a
 * newline, so the edit stays within the document.
 */
export function deleteLinesEdit(document: LangiumDocument, firstLine: number, lastLine: number): TextEdit {
    const lineCount = document.textDocument.lineCount;
    const end = lastLine + 1 < lineCount
        ? Position.create(lastLine + 1, 0)
        : document.textDocument.positionAt(document.textDocument.getText().length);
    return { range: { start: Position.create(firstLine, 0), end }, newText: '' };
}
