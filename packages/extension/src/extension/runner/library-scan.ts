/**
 * Finding jpipe-runner steps in a Python file by reading it, never by running it.
 *
 * A step library is imported to be run, and importing a module runs its top-level code. Listing
 * the libraries of a workspace must not do that — it happens on every keystroke, to every Python
 * file — so this reads the text: a small tokenizer that knows where strings and comments are,
 * then a scan for the decorators jpipe-runner exports (jpipe-vscode ADR-VSC-0025).
 *
 * What counts as a step is what jpipe-runner's authoring guide shows: `@evidence`, `@strategy`,
 * `@sub_conclusion` or `@conclusion` with parentheses, imported by name from `jpipe_runner`
 * (aliases included), or reached through `import jpipe_runner [as x]`. A decorator re-exported
 * through another module of the project is not seen; the runner would see it, so the cost of that
 * miss is a library this view does not list, never one it lists wrongly.
 */

export const STEP_KINDS = ['evidence', 'strategy', 'sub_conclusion', 'conclusion'] as const;
export type StepKind = typeof STEP_KINDS[number];

const RUNNER_MODULE = 'jpipe_runner';

/**
 * One thing a step declares it observes, by the parameter that receives it (jpipe-runner's
 * `docs/observables.md`): a file or a glob, written as a string or `File(...)`; a value in a JSON
 * file, `JsonValue(path, pointer)`; an environment variable, `Env(name)`; or anything else, an
 * observable of the library's own or a value computed at run time, which only running it could
 * tell, kept as written. Paths are as written, relative to the library's file.
 */
export type Observed =
    | { parameter: string; kind: 'file'; path: string }
    | { parameter: string; kind: 'json'; path: string; pointer?: string }
    | { parameter: string; kind: 'env'; name: string }
    | { parameter: string; kind: 'other'; text: string };

/** A step the file declares. */
export interface Step {
    kind: StepKind;
    /** The element ids given as string literals; an id computed at run time cannot be read. */
    ids: string[];
    /** What it declares it observes, in `observes={...}`; empty when it declares nothing. */
    observes: Observed[];
    /** The decorated function, if the decorator is followed by one. */
    functionName?: string;
    /** Zero-based line of the decorator. */
    line: number;
}

type Token =
    | { type: 'name'; value: string; line: number }
    | { type: 'string'; value: string; formatted: boolean; line: number; prefix?: string }
    | { type: 'op'; value: string; line: number }
    | { type: 'newline'; line: number };
type NameToken = Extract<Token, { type: 'name' }>;
type StringToken = Extract<Token, { type: 'string' }>;

const OPENERS = new Set(['(', '[', '{']);
const CLOSERS = new Set([')', ']', '}']);
const TWO_CHAR_OPS = new Set(['==', '!=', '<=', '>=', ':=', '->', '**', '//', '<<', '>>']);
const STRING_PREFIX = /^[rRbBuUfF]{1,2}$/;
const NAME_START = /[\p{L}_]/u;
const NAME_PART = /[\p{L}\p{N}_]/u;

/**
 * Python, reduced to what the scan needs: names, string literals with their contents, operators,
 * and the ends of logical lines. Comments vanish, and so does a newline inside brackets, which is
 * how a decorator spread over several lines stays one statement.
 */
export function tokenize(text: string): Token[] {
    const tokens: Token[] = [];
    let line = 0;
    let depth = 0;
    let i = 0;
    const newline = () => {
        if (depth === 0 && tokens.length > 0 && tokens[tokens.length - 1].type !== 'newline') {
            tokens.push({ type: 'newline', line });
        }
    };
    while (i < text.length) {
        if (text[i] === '\n') { newline(); line++; i++; continue; }
        const blank = blankAt(text, i);
        if (blank) {
            i += blank.length;
            line += blank.lines;
            continue;
        }
        const read = tokenAt(text, i, line);
        tokens.push(read.token);
        if (read.token.type === 'op') depth = Math.max(0, depth + nesting(read.token));
        i = read.end;
        line = read.line;
    }
    newline();
    return tokens;
}

/** What is at `i` when it is no token: a blank, a continued line, a comment. Its length, and the lines it ends. */
function blankAt(text: string, i: number): { length: number; lines: number } | undefined {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f') return { length: 1, lines: 0 };
    if (c === '\\' && text[i + 1] === '\n') return { length: 2, lines: 1 };
    if (c === '\\' && text[i + 1] === '\r' && text[i + 2] === '\n') return { length: 3, lines: 1 };
    if (c !== '#') return undefined;
    let end = i;
    while (end < text.length && text[end] !== '\n') end++;
    return { length: end - i, lines: 0 };
}

/** A token, where it ends, and the line reading goes on from: a string may span several. */
interface Read {
    token: Token;
    end: number;
    line: number;
}

/** The token starting at `i`, which is neither a blank nor the end of a line. */
function tokenAt(text: string, i: number, line: number): Read {
    const c = text[i];
    if (NAME_START.test(c)) return wordAt(text, i, line);
    if (c === '"' || c === "'") return readString(text, i, false, line);
    if (/\d/.test(c)) {
        let end = i + 1;
        while (end < text.length && /[\w.]/.test(text[end])) end++;
        return { token: { type: 'op', value: 'number', line }, end, line };
    }
    const pair = text.slice(i, i + 2);
    const value = TWO_CHAR_OPS.has(pair) ? pair : c;
    return { token: { type: 'op', value, line }, end: i + value.length, line };
}

/** A name, or the string literal a prefix such as `r` or `f` introduces. */
function wordAt(text: string, i: number, line: number): Read {
    let end = i + 1;
    while (end < text.length && NAME_PART.test(text[end])) end++;
    const word = text.slice(i, end);
    if ((text[end] === '"' || text[end] === "'") && STRING_PREFIX.test(word)) {
        const read = readString(text, end, /[fF]/.test(word), line);
        return { ...read, token: { ...read.token, prefix: word.toLowerCase() } as StringToken };
    }
    return { token: { type: 'name', value: word, line }, end, line };
}

/** What a token does to the depth of brackets: opens one, closes one, or neither. */
function nesting(token: Token): number {
    if (token.type !== 'op') return 0;
    if (OPENERS.has(token.value)) return 1;
    return CLOSERS.has(token.value) ? -1 : 0;
}

/** A string literal starting at its opening quote. Its value is its contents, escapes left as written. */
function readString(text: string, start: number, formatted: boolean, startLine: number): Read {
    const quote = text[start];
    const triple = text.slice(start, start + 3) === quote.repeat(3);
    const delimiter = triple ? quote.repeat(3) : quote;
    let line = startLine;
    let i = start + delimiter.length;
    const contentStart = i;
    while (i < text.length) {
        if (text[i] === '\\') {
            // Even in a raw string a backslash keeps the next quote from closing it.
            if (text[i + 1] === '\n') line++;
            i += 2;
            continue;
        }
        if (text.startsWith(delimiter, i)) {
            const value = text.slice(contentStart, i);
            return { token: { type: 'string', value, formatted, line: startLine }, line, end: i + delimiter.length };
        }
        if (text[i] === '\n') {
            line++;
            // An unterminated single-quoted string ends at the line, as Python's tokenizer would
            // complain there; carrying on would swallow the rest of the file.
            if (!triple) break;
        }
        i++;
    }
    return { token: { type: 'string', value: text.slice(contentStart, i), formatted, line: startLine }, line, end: i };
}

/** jpipe-runner's own observables, which an `observes` value may construct. */
const OBSERVABLES = ['File', 'JsonValue', 'Env'] as const;
type ObservableClass = typeof OBSERVABLES[number];
const isObservable = (name: string): name is ObservableClass => (OBSERVABLES as readonly string[]).includes(name);

/** The names a file binds to jpipe-runner: decorator and observable names to what they are, and module aliases. */
interface Imports {
    decorators: Map<string, StepKind>;
    observables: Map<string, ObservableClass>;
    modules: Set<string>;
}

const isStepKind = (name: string): name is StepKind => (STEP_KINDS as readonly string[]).includes(name);

/** Split the token stream into logical lines. */
function statements(tokens: readonly Token[]): Token[][] {
    const result: Token[][] = [];
    let current: Token[] = [];
    for (const token of tokens) {
        if (token.type === 'newline') {
            if (current.length > 0) result.push(current);
            current = [];
        } else {
            current.push(token);
        }
    }
    if (current.length > 0) result.push(current);
    return result;
}

const isName = (t: Token | undefined, value?: string): t is NameToken =>
    t?.type === 'name' && (value === undefined || t.value === value);
const isOp = (t: Token | undefined, value: string) => t?.type === 'op' && t.value === value;

/** The name `as` gives what is at `i`, if it is given one. */
function aliasAfter(tokens: readonly Token[], i: number): string | undefined {
    const alias = tokens[i + 2];
    return isName(tokens[i + 1], 'as') && isName(alias) ? alias.value : undefined;
}

function readImports(lines: readonly Token[][]): Imports {
    const imports: Imports = { decorators: new Map(), observables: new Map(), modules: new Set() };
    for (const tokens of lines) {
        if (isName(tokens[0], 'from') && isName(tokens[1], RUNNER_MODULE) && isName(tokens[2], 'import')) {
            readNamesImported(tokens.slice(3), imports);
        }
        // The observables are also importable from the module that defines them.
        if (isName(tokens[0], 'from') && isName(tokens[1], RUNNER_MODULE) && isOp(tokens[2], '.') && isName(tokens[3], 'observables') && isName(tokens[4], 'import')) {
            readObservablesImported(tokens.slice(5), imports);
        }
        if (isName(tokens[0], 'import')) readModulesImported(tokens, imports);
    }
    return imports;
}

/** from jpipe_runner import a, b as c   /   from jpipe_runner import (a, b)   /   import * */
function readNamesImported(rest: readonly Token[], imports: Imports): void {
    const names = rest.filter(t => !isOp(t, '(') && !isOp(t, ')'));
    if (isOp(names[0], '*')) {
        for (const kind of STEP_KINDS) imports.decorators.set(kind, kind);
        for (const observable of OBSERVABLES) imports.observables.set(observable, observable);
        return;
    }
    for (let i = 0; i < names.length; i++) {
        const imported = names[i];
        if (!isName(imported)) continue;
        const alias = aliasAfter(names, i);
        if (alias !== undefined) i += 2;
        if (isStepKind(imported.value)) imports.decorators.set(alias ?? imported.value, imported.value);
        if (isObservable(imported.value)) imports.observables.set(alias ?? imported.value, imported.value);
    }
}

/** from jpipe_runner.observables import File, Env as E: observables only, never a step decorator. */
function readObservablesImported(rest: readonly Token[], imports: Imports): void {
    const names = rest.filter(t => !isOp(t, '(') && !isOp(t, ')'));
    if (isOp(names[0], '*')) {
        for (const observable of OBSERVABLES) imports.observables.set(observable, observable);
        return;
    }
    for (let i = 0; i < names.length; i++) {
        const imported = names[i];
        if (!isName(imported)) continue;
        const alias = aliasAfter(names, i);
        if (alias !== undefined) i += 2;
        if (isObservable(imported.value)) imports.observables.set(alias ?? imported.value, imported.value);
    }
}

/** import jpipe_runner   /   import os, jpipe_runner as jr   /   import jpipe_runner.x */
function readModulesImported(tokens: readonly Token[], imports: Imports): void {
    for (let i = 1; i < tokens.length; i++) {
        if (!isName(tokens[i], RUNNER_MODULE) || (i > 1 && !isOp(tokens[i - 1], ','))) continue;
        // `import jpipe_runner.x` binds `jpipe_runner` too; `import jpipe_runner.x as y`
        // binds `y` to the submodule, which has no step decorators.
        let end = i + 1;
        while (isOp(tokens[end], '.') && isName(tokens[end + 1])) end += 2;
        const dotted = end > i + 1;
        const alias = aliasAfter(tokens, end - 1);
        if (alias === undefined) imports.modules.add(RUNNER_MODULE);
        else if (!dotted) imports.modules.add(alias);
    }
}

/** The kind a decorator line names, if it is a step decorator, and where its `(` is. */
function decoratorKind(tokens: readonly Token[], imports: Imports): { kind: StepKind; open: number } | undefined {
    const first = tokens[1];
    if (!isName(first)) return undefined;
    // @evidence(…) or an alias of it
    if (isOp(tokens[2], '(')) {
        const kind = imports.decorators.get(first.value);
        return kind ? { kind, open: 2 } : undefined;
    }
    // @jpipe_runner.evidence(…) or @jr.evidence(…)
    const member = tokens[3];
    if (imports.modules.has(first.value) && isOp(tokens[2], '.') && isName(member) && isOp(tokens[4], '(')) {
        return isStepKind(member.value) ? { kind: member.value, open: 4 } : undefined;
    }
    return undefined;
}

/**
 * The positional string-literal arguments of a call whose `(` is at `open`: the element ids.
 *
 * Reading stops at the first keyword argument or unpacking, which is where jpipe-runner's
 * decorators stop taking ids. An argument that is not a plain literal — a name, an f-string, an
 * expression — is skipped: its value only exists when the code runs.
 */
function literalArguments(tokens: readonly Token[], open: number): string[] {
    const ids: string[] = [];
    let depth = 0;
    let argument: Token[] = [];
    const flush = () => {
        const strings = argument.filter((t): t is StringToken => t.type === 'string');
        // Adjacent literals are one string to Python: "release:" "e1".
        if (argument.length > 0 && strings.length === argument.length && strings.every(s => !s.formatted)) {
            ids.push(strings.map(s => s.value).join(''));
        }
        argument = [];
    };
    for (let i = open + 1; i < tokens.length; i++) {
        const token = tokens[i];
        if (depth === 0) {
            // The call's own `)`, or the argument after the last id.
            if (nesting(token) < 0 || (argument.length === 0 && endsIds(tokens, i))) {
                flush();
                break;
            }
            if (isOp(token, ',')) { flush(); continue; }
        }
        depth += nesting(token);
        argument.push(token);
    }
    return ids;
}

/** Whether an argument starting at `i` is a keyword argument or an unpacking: no id comes after it. */
function endsIds(tokens: readonly Token[], i: number): boolean {
    const token = tokens[i];
    return (isName(token) && isOp(tokens[i + 1], '=')) || isOp(token, '*') || isOp(token, '**');
}

/** The arguments of a call whose `(` is at `open`, each as its tokens, split at its own commas. */
function callArguments(tokens: readonly Token[], open: number): Token[][] {
    const args: Token[][] = [];
    let depth = 0;
    let argument: Token[] = [];
    for (let i = open + 1; i < tokens.length; i++) {
        const token = tokens[i];
        if (depth === 0 && nesting(token) < 0) break;
        if (depth === 0 && isOp(token, ',')) {
            args.push(argument);
            argument = [];
            continue;
        }
        depth += nesting(token);
        argument.push(token);
    }
    if (argument.length > 0) args.push(argument);
    return args;
}

/** `tokens` split at the commas of their outermost brackets, `{a, b}` → `a`, `b`. */
function itemsWithin(tokens: readonly Token[]): Token[][] {
    return callArguments(tokens, 0);
}

/**
 * The value of a plain string literal, adjacent literals joined, as Python reads it: escapes
 * decoded unless it is raw. Undefined for anything else, an f-string, bytes, or an escape this
 * cannot decode (`\N{...}`): what such a value is, only Python could say.
 */
function literal(tokens: readonly Token[]): string | undefined {
    if (tokens.length === 0 || !tokens.every((t): t is StringToken => t.type === 'string' && !t.formatted && !t.prefix?.includes('b'))) {
        return undefined;
    }
    const values = (tokens as StringToken[]).map(t => t.prefix?.includes('r') ? t.value : decoded(t.value));
    return values.includes(undefined) ? undefined : values.join('');
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
    '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\n': ''
};

/** The escapes of a non-raw Python `str` literal's contents, decoded; undefined for one that cannot be. */
export function decoded(contents: string): string | undefined {
    let out = '';
    let i = 0;
    while (i < contents.length) {
        if (contents[i] !== '\\') {
            out += contents[i++];
            continue;
        }
        const c = contents[i + 1] ?? '';
        const hex = { x: 2, u: 4, U: 8 }[c];
        if (c in SIMPLE_ESCAPES) {
            out += SIMPLE_ESCAPES[c];
            i += 2;
        } else if (hex !== undefined) {
            const digits = contents.slice(i + 2, i + 2 + hex);
            if (!new RegExp(`^[0-9a-fA-F]{${hex}}$`).test(digits)) return undefined;
            const point = Number.parseInt(digits, 16);
            if (point > 0x10ffff) return undefined;
            out += String.fromCodePoint(point);
            i += 2 + hex;
        } else if (/[0-7]/.test(c)) {
            const digits = /^[0-7]{1,3}/.exec(contents.slice(i + 1))![0];
            out += String.fromCodePoint(Number.parseInt(digits, 8));
            i += 1 + digits.length;
        } else if (c === 'N') {
            return undefined;
        } else {
            // An escape Python does not know keeps its backslash.
            out += `\\${c}`;
            i += 2;
        }
    }
    return out;
}

/** `tokens` as code, near enough to how they were written, for what cannot be read. */
function asWritten(tokens: readonly Token[]): string {
    return tokens.map(t => {
        if (t.type === 'string') return JSON.stringify(t.value);
        if (t.type === 'op' && t.value === ',') return ', ';
        return t.type === 'newline' ? '' : t.value;
    }).join('');
}

/** The value given to keyword `name` among a call's arguments. */
function keyword(args: readonly Token[][], name: string): Token[] | undefined {
    return args.find(a => isName(a[0], name) && isOp(a[1], '='))?.slice(2);
}

/** Which of jpipe-runner's observables `tokens` construct, and where the call's `(` is. */
function observableCall(tokens: readonly Token[], imports: Imports): { observable: ObservableClass; open: number } | undefined {
    const first = tokens[0];
    if (!isName(first)) return undefined;
    const named = imports.observables.get(first.value);
    const member = tokens[2];
    let call: { observable: ObservableClass; open: number } | undefined;
    if (named && isOp(tokens[1], '(')) call = { observable: named, open: 1 };
    else if (imports.modules.has(first.value) && isOp(tokens[1], '.') && isName(member) && isObservable(member.value) && isOp(tokens[3], '(')) {
        call = { observable: member.value, open: 3 };
    }
    // The call must be the whole value: `File("a") if X else File("b")` is not `File("a")`.
    return call && closing(tokens, call.open) === tokens.length - 1 ? call : undefined;
}

/** Where the bracket opened at `open` closes, or -1 when it does not. */
function closing(tokens: readonly Token[], open: number): number {
    let depth = 0;
    for (let i = open; i < tokens.length; i++) {
        depth += nesting(tokens[i]);
        if (depth === 0) return i;
    }
    return -1;
}

/** What the value `tokens`, given to `parameter`, observes. */
function observedValue(parameter: string, tokens: readonly Token[], imports: Imports): Observed {
    const other: Observed = { parameter, kind: 'other', text: asWritten(tokens) };
    const path = literal(tokens);
    if (path !== undefined) return { parameter, kind: 'file', path };
    const call = observableCall(tokens, imports);
    if (!call) return other;
    const args = callArguments(tokens, call.open);
    const positional = args.filter(a => !(isName(a[0]) && isOp(a[1], '=')));
    const argument = (index: number, name: string): string | undefined => {
        const given = keyword(args, name) ?? positional[index];
        return given ? literal(given) : undefined;
    };
    if (call.observable === 'Env') {
        const name = argument(0, 'name');
        return name === undefined ? other : { parameter, kind: 'env', name };
    }
    const file = argument(0, 'path');
    if (file === undefined) return other;
    if (call.observable === 'File') return { parameter, kind: 'file', path: file };
    const pointerGiven = keyword(args, 'pointer') ?? positional[1];
    const pointer = pointerGiven ? literal(pointerGiven) : undefined;
    if (pointerGiven && pointer === undefined) return other;
    return { parameter, kind: 'json', path: file, ...(pointer === undefined ? {} : { pointer }) };
}

/**
 * What a decorator whose `(` is at `open` declares its step observes: its `observes={...}`, read
 * entry by entry. A mapping that is not written out, such as a name bound elsewhere, is one entry
 * kept as written, under no parameter.
 */
function observesOf(tokens: readonly Token[], open: number, imports: Imports): Observed[] {
    const value = keyword(callArguments(tokens, open), 'observes');
    if (!value || value.length === 0) return [];
    if (!isOp(value[0], '{') || !isOp(value.at(-1), '}')) return [{ parameter: '', kind: 'other', text: asWritten(value) }];
    return itemsWithin(value).flatMap((entry): Observed[] => {
        let depth = 0;
        const colon = entry.findIndex(t => {
            const at = depth === 0 && isOp(t, ':');
            depth += nesting(t);
            return at;
        });
        if (colon < 0) return [];
        const parameter = literal(entry.slice(0, colon));
        return parameter === undefined ? [] : [observedValue(parameter, entry.slice(colon + 1), imports)];
    });
}

/** Every step `text` declares, in the order written. */
export function scanLibrary(text: string): Step[] {
    return scanFile(text).steps;
}

/**
 * Whether `text` is a step library, and its steps.
 *
 * A file is one when it applies a step decorator, or imports one by name from `jpipe_runner`:
 * a library just started, with its imports written and no step yet, is a library being written,
 * and dropping it from the list until its first step would make it vanish the moment it is
 * created. A file importing only `Pass` and `Fail`, or the module without applying a decorator
 * from it, is a helper, and is not one.
 */
export function scanFile(text: string): { isLibrary: boolean; steps: Step[] } {
    // Nearly every Python file is not a step library; most never mention the module at all.
    if (!text.includes(RUNNER_MODULE)) return { isLibrary: false, steps: [] };
    const lines = statements(tokenize(text));
    const imports = readImports(lines);
    if (imports.decorators.size === 0 && imports.modules.size === 0) return { isLibrary: false, steps: [] };
    const steps = stepsIn(lines, imports);
    return { isLibrary: steps.length > 0 || imports.decorators.size > 0, steps };
}

function stepsIn(lines: readonly Token[][], imports: Imports): Step[] {
    const steps: Step[] = [];
    let pending: Step[] = [];
    for (const tokens of lines) {
        if (isOp(tokens[0], '@')) {
            const found = decoratorKind(tokens, imports);
            if (found) {
                pending.push({
                    kind: found.kind,
                    ids: literalArguments(tokens, found.open),
                    observes: observesOf(tokens, found.open, imports),
                    line: tokens[0].line
                });
            }
            continue;
        }
        const def = isName(tokens[0], 'async') ? 1 : 0;
        const functionName = tokens[def + 1];
        if (isName(tokens[def], 'def') && isName(functionName)) {
            steps.push(...pending.map(step => ({ ...step, functionName: functionName.value })));
        } else {
            steps.push(...pending);
        }
        pending = [];
    }
    steps.push(...pending);
    return steps;
}
