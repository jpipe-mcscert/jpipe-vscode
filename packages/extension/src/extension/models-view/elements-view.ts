import * as path from 'node:path';
import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import type { JpipeLogger } from '../logger.js';
import { messageOf } from '../../shared/errors.js';
import { cursorAt, type Model } from './models-tree.js';
import { editorRange, sameFile, type ModelsView } from './models-view.js';
import type { LibrariesView } from '../runner/libraries-view.js';
import { bindSteps, bindingOf, stepLabel, stepNote, stepProblem, stepsUnder, type Bindings, type LibraryStep } from '../runner/step-binding.js';
import {
    ELEMENT_COLORS,
    ELEMENT_ICONS,
    elementAt,
    elementLabel,
    elementOrigin,
    fetchElements,
    viewMessage,
    type Element,
    type ElementList
} from './elements-tree.js';
import { TreeLoader } from './tree-loader.js';
import { checkItem, observedBy, type ObservedItem, type ObservedState } from '../runner/observed.js';

export const ELEMENTS_VIEW_ID = 'jpipe.elements';

/** A step of a checked library, under the element it implements. */
interface StepRow {
    element: Element;
    step: LibraryStep;
}

/** Something an element's step observes, under the element, with what the disk says once checked. */
interface ObservedRow {
    element: Element;
    observed: { item: ObservedItem; state?: ObservedState };
}

/** A file a glob an element observes matches. */
interface MatchRow {
    owner: ObservedRow;
    file: string;
}

type Row = Element | StepRow | ObservedRow | MatchRow;

const isStep = (row: Row): row is StepRow => 'step' in row;
const isObserved = (row: Row): row is ObservedRow => 'observed' in row;
const isMatch = (row: Row): row is MatchRow => 'owner' in row;
/** The element a row is about. */
function elementOfRow(row: Row): Element {
    if (isMatch(row)) return row.owner.element;
    return 'element' in row ? row.element : row;
}

/** How long file changes are let settle before what is observed is checked again. */
const RECHECK_DELAY_MS = 300;

const NO_BINDINGS: Bindings = { steps: new Map(), divergent: new Map(), ambiguous: new Map() };

/**
 * The jPipe activity's Outline: the elements of the model selected in Models.
 *
 * It follows Models rather than the editor, so a model can be looked into without opening its
 * file — and since Models follows the editor, it follows the editor too. Within the model, it
 * selects the element the cursor is in, as the Explorer's Outline does.
 *
 * Its rows are the model's elements as the language server lists them, for every kind of model: its
 * own in the order written, then those it inherits or is built from, under the ids the compiler
 * gives them (`T:e1`, `P:b`); `elements-tree.ts` says how they read. A list the server cannot vouch
 * for whole, as for a model built on a composition the compiler has not built yet, says so, and is
 * asked for again when its file is checked again, which a compiler report arriving does. Once a
 * library is checked, each element has under it the steps implementing it, as `step-binding.ts`
 * works them out, then what those steps observe, checked on disk as the files change
 * (`observed.ts`): only evidence observes, so only an evidence has those rows.
 */
export class ElementsView implements vscode.TreeDataProvider<Row>, vscode.Disposable {
    private readonly changeEmitter = new vscode.EventEmitter<undefined>();
    readonly onDidChangeTreeData = this.changeEmitter.event;

    private readonly view: vscode.TreeView<Row>;
    private readonly disposables: vscode.Disposable[] = [];
    private model: Model | undefined;
    private list: ElementList | undefined;
    /** Loaded as the Models view is: long enough to let a name be typed, short enough to look live. */
    private readonly loader = new TreeLoader(
        () => this.load(),
        () => this.view.visible,
        () => this.changeEmitter.fire(undefined));
    /** The id of the row last selected; see `ModelsView.selectedKey` for why it is kept here. */
    private selectedId: string | undefined;
    /** The steps of the checked libraries implementing each element, by element id. */
    private bindings: Bindings = NO_BINDINGS;
    /** Whether any library was checked when the steps were bound: what "no step" is said against. */
    private anyChecked = false;
    /** What each element's steps observe, by element id, in the order declared. */
    private observed = new Map<string, ObservedRow[]>();
    /** Counts the full checks, so a slow one does not overwrite a newer one. */
    private checks = 0;
    private recheckTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(
        private readonly client: LanguageClient,
        private readonly models: ModelsView,
        private readonly libraries: LibrariesView,
        private readonly logger: JpipeLogger
    ) {
        this.view = vscode.window.createTreeView(ELEMENTS_VIEW_ID, { treeDataProvider: this });
        this.model = models.currentModel;

        // An element opened from here, declared in a model this one inherits or is built from, keeps
        // this model current while the cursor is in it.
        models.keepCurrentWhen((uri, position) => (this.list?.elements ?? []).some(element =>
            element.declaredIn !== undefined && element.location !== undefined && sameFile(element.location.uri, uri) &&
            new vscode.Range(element.location.range.start.line, element.location.range.start.character,
                element.location.range.end.line, element.location.range.end.character).contains(position)));

        this.disposables.push(
            this.view,
            this.changeEmitter,
            // Checking a library changes which elements have a step; the elements themselves do not.
            libraries.onDidChange(() => {
                this.bind();
                this.changeEmitter.fire(undefined);
            }),
            models.onDidChangeCurrentModel(model => {
                this.model = model;
                this.selectedId = undefined;
                this.refresh();
            }),
            vscode.workspace.onDidChangeTextDocument(e => {
                if (this.isShown(e.document.uri) && e.contentChanges.length > 0) this.loader.scheduleRefresh();
            }),
            // The server checks the model's file again when the compiler's report arrives, which may
            // make a partial list whole, and when a file it loads changes on disk, even a closed one,
            // which may change a whole one: either publishes the file's diagnostics.
            vscode.languages.onDidChangeDiagnostics(e => {
                if (this.list && e.uris.some(uri => this.isModelFile(uri))) this.loader.scheduleRefresh();
            }),
            this.view.onDidChangeSelection(e => {
                // A step counts as its element, so moving the cursor within that element leaves it selected.
                const row = e.selection[0];
                if (row) this.selectedId = elementOfRow(row).id;
            }),
            ...this.watchObserved(),
            this.view.onDidChangeVisibility(e => {
                if (e.visible && this.loader.isStale) this.refresh();
                // A file outside the workspace is not watched: it is checked again when it can be seen.
                else if (e.visible) void this.check();
            }),
            vscode.window.onDidChangeWindowState(state => {
                if (state.focused && this.view.visible) void this.check();
            }),
            vscode.window.onDidChangeTextEditorSelection(e => {
                if (e.textEditor === vscode.window.activeTextEditor) void this.revealElementAtCursor();
            })
        );
    }

    private isModelFile(uri: vscode.Uri): boolean {
        return this.model !== undefined && sameFile(this.model.uri, uri);
    }

    /** Whether `uri` holds something on show: the model, or a model it inherits or is built from. */
    private isShown(uri: vscode.Uri): boolean {
        return this.isModelFile(uri) || (this.list?.elements ?? []).some(e =>
            e.location !== undefined && sameFile(e.location.uri, uri));
    }

    refresh(): void {
        this.loader.refresh();
    }

    private async load(): Promise<void> {
        const selected = this.model;
        // The model is found in its file by where it was: after an edit above it, that is where
        // the server places it now, not where it was when it was selected.
        const model = selected && ((await this.models.freshModels()).find(m => m.key === selected.key) ?? selected);
        if (selected !== this.model) return;
        this.model = model;
        this.view.description = model?.name;
        if (model) {
            try {
                await this.client.start();
                const list = await fetchElements((method, params) => this.client.sendRequest(method, params), model);
                // The selection may have moved on while the server was answering.
                if (model !== this.model) return;
                this.list = list;
            } catch (err: unknown) {
                this.logger.error(`Could not list the elements of ${model.name}: ${messageOf(err)}`);
                this.list = undefined;
            }
        } else {
            this.list = { complete: true, elements: [] };
        }
        this.view.message = viewMessage(model, this.list);
        this.bind();
    }

    private get elements(): Element[] | undefined {
        return this.list?.elements;
    }

    private bind(): void {
        this.anyChecked = this.libraries.checkedLibraries().length > 0;
        this.bindings = this.model && this.elements
            ? bindSteps(this.model.name, this.elements, this.libraries.checkedSteps())
            : NO_BINDINGS;
        const pathOf = (uri: string): string => vscode.Uri.parse(uri).fsPath;
        // What was checked is kept: the watcher, the view coming back and the window regaining
        // focus check again, so a refresh of the model does not walk every glob anew.
        const known = new Map([...this.observed.values()].flat().map(row => [row.observed.item.key, row.observed.state]));
        this.observed = new Map((this.elements ?? []).map(element => [
            element.id,
            observedBy(this.bindings.steps.get(element.id) ?? [], pathOf).map(item => ({ element, observed: { item, state: known.get(item.key) } }))
        ]));
        void this.check(true);
    }

    /** Check on disk what every element observes (only what is not checked yet, when `newOnly`), then show it. */
    private async check(newOnly = false): Promise<void> {
        const rows = [...this.observed.values()].flat().filter(row => !newOnly || row.observed.state === undefined);
        if (rows.length === 0) return;
        // Only a newer full check makes this one's answers old: one for new rows only does not.
        const generation = newOnly ? this.checks : ++this.checks;
        const states = await Promise.all(rows.map(row => checkItem(row.observed.item).catch((): undefined => undefined)));
        if (generation !== this.checks) return;
        // A refresh while it ran replaced the rows: the answers go to the rows on show, by what they observe.
        const found = new Map(rows.map((row, i) => [row.observed.item.key, states[i]]));
        for (const row of [...this.observed.values()].flat()) {
            if (found.has(row.observed.item.key)) row.observed.state = found.get(row.observed.item.key);
        }
        this.changeEmitter.fire(undefined);
    }

    /** A change to a file some element observes, or could once it exists, checks again. */
    private watchObserved(): vscode.Disposable[] {
        const watcher = vscode.workspace.createFileSystemWatcher('**/*');
        const changed = (uri: vscode.Uri): void => {
            if (!this.observes(uri.fsPath)) return;
            clearTimeout(this.recheckTimer);
            this.recheckTimer = setTimeout(() => void this.check(), RECHECK_DELAY_MS);
        };
        return [watcher, watcher.onDidCreate(changed), watcher.onDidDelete(changed), watcher.onDidChange(changed),
            { dispose: () => clearTimeout(this.recheckTimer) }];
    }

    private observes(file: string): boolean {
        return [...this.observed.values()].flat().some(({ observed: { item } }) => {
            if (item.kind !== 'file' && item.kind !== 'json') return false;
            if (item.kind === 'file' && item.anchor) return file.startsWith(item.anchor + path.sep);
            return file === item.path;
        });
    }

    async getChildren(row?: Row): Promise<Row[]> {
        if (row && isObserved(row)) {
            const state = row.observed.state;
            return state?.state === 'matches' ? state.files.map(file => ({ owner: row, file })) : [];
        }
        if (row && !isStep(row) && !isMatch(row)) {
            return [
                ...stepsUnder(bindingOf(this.bindings, row.id)).map((step): Row => ({ element: row, step })),
                ...(this.observed.get(row.id) ?? [])
            ];
        }
        if (row) return [];
        await this.loader.loaded();
        setTimeout(() => void this.revealElementAtCursor(), 0);
        return this.elements ?? [];
    }

    getParent(row: Row): Row | undefined {
        if (isMatch(row)) return row.owner;
        return isStep(row) || isObserved(row) ? row.element : undefined;
    }

    getTreeItem(row: Row): vscode.TreeItem {
        if (isMatch(row)) return this.matchItem(row);
        if (isObserved(row)) return this.observedItem(row);
        return isStep(row) ? this.stepItem(row) : this.elementItem(row);
    }

    /** Something a step observes: what it is, what the disk says, and a click that opens the file. */
    private observedItem(row: ObservedRow): vscode.TreeItem {
        const { item, state } = row.observed;
        const shown = observedLabel(item);
        const row_ = new vscode.TreeItem(shown, state?.state === 'matches'
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None);
        row_.id = `${row.element.id}>observes>${item.key}`;
        const says = stateText(state);
        row_.description = says ? `observes · ${says}` : 'observes';
        row_.iconPath = observedIcon(item, state);
        const receives = item.parameters.length ? `${item.parameters.join(', ')} ← ` : '';
        row_.tooltip = [`${receives}${shown}`, says].filter(Boolean).join('\n');
        const file = (item.kind === 'file' && !item.glob) || item.kind === 'json' ? item.path : undefined;
        // A file that is there opens, a JSON one too when its value cannot be read: what is wrong is in it.
        const opens = state?.state === 'found' || state?.state === 'value' ||
            (item.kind === 'json' && state?.state === 'missing' && state.reason !== 'not found' && state.reason !== 'not a file');
        if (file && opens) {
            row_.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(file)] };
        }
        return row_;
    }

    /** A file a glob matches, which opens. */
    private matchItem(row: MatchRow): vscode.TreeItem {
        const uri = vscode.Uri.file(row.file);
        const item = new vscode.TreeItem(vscode.workspace.asRelativePath(uri), vscode.TreeItemCollapsibleState.None);
        item.id = `${row.owner.element.id}>observes>${row.owner.observed.item.key}>${row.file}`;
        item.resourceUri = uri;
        item.iconPath = vscode.ThemeIcon.File;
        item.command = { command: 'vscode.open', title: 'Open', arguments: [uri] };
        return item;
    }

    /** A step: the function, the library it is in, and a click that opens it there. */
    private stepItem({ element, step }: StepRow): vscode.TreeItem {
        const library = vscode.Uri.parse(step.libraryUri);
        const item = new vscode.TreeItem(stepLabel(step), vscode.TreeItemCollapsibleState.None);
        item.id = `${element.id}>${step.libraryUri}#${step.line}`;
        // The library's own file icon, from the user's icon theme: the Python logo in most of them.
        item.resourceUri = library;
        item.iconPath = vscode.ThemeIcon.File;
        item.description = vscode.workspace.asRelativePath(library);
        const binds = stepProblem(bindingOf(this.bindings, element.id), step) ?? `Implements ${element.id}`;
        item.tooltip = `${binds}\n${vscode.workspace.asRelativePath(library)}, line ${step.line + 1}`;
        item.command = {
            command: 'vscode.open',
            title: 'Open',
            arguments: [library, { selection: new vscode.Range(step.line, 0, step.line, 0) }]
        };
        return item;
    }

    private elementItem(element: Element): vscode.TreeItem {
        const binding = bindingOf(this.bindings, element.id);
        // Open by default: the steps are what a checked library is looked at for.
        const item = new vscode.TreeItem(elementLabel(element), stepsUnder(binding).length || this.observed.get(element.id)?.length
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.None);
        item.id = element.id;
        item.iconPath = new vscode.ThemeIcon(ELEMENT_ICONS[element.kind], new vscode.ThemeColor(ELEMENT_COLORS[element.kind]));
        // In grey, only what is wrong: a required element no step implements, one with several, one a
        // step designates along with others, or one an ambiguous step id concerns.
        item.description = stepNote(element.kind, binding, this.anyChecked);
        const origin = elementOrigin(element);
        item.tooltip = `${element.kind === 'support' ? '@support' : element.kind} ${element.id}` +
            (element.label ? `\n${element.label}` : '') +
            (origin ? `\n${origin}` : '');
        if (this.model) {
            // An element opens where it is declared, which may be another model's file; one an
            // operator made up has no declaration, and opens the model.
            const at = element.location ?? { uri: this.model.uri, selection: this.model.selection };
            item.command = {
                command: 'vscode.open',
                title: 'Open',
                arguments: [vscode.Uri.parse(at.uri), { selection: editorRange(cursorAt(at.selection)) }]
            };
        }
        return item;
    }

    /** Select the element the cursor is in, when the cursor is in the model being shown. */
    private async revealElementAtCursor(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!this.view.visible || !editor || !this.isModelFile(editor.document.uri) || !this.elements) return;
        const { line, character } = editor.selection.active;
        const element = elementAt(this.elements, { line, character });
        if (!element || element.id === this.selectedId) return;
        try {
            await this.view.reveal(element, { select: true, focus: false });
        } catch {
            // The list was replaced mid-reveal; the next cursor move retries.
        }
    }

    dispose(): void {
        this.loader.dispose();
        for (const d of this.disposables) d.dispose();
    }
}

/** What an observed thing is called in its row: a path as the workspace names it, or as written. */
function observedLabel(item: ObservedItem): string {
    switch (item.kind) {
        case 'file': return item.refused ? item.path : vscode.workspace.asRelativePath(item.path);
        case 'json': {
            const file = item.refused ? item.path : vscode.workspace.asRelativePath(item.path);
            return item.pointer ? `${file}#${item.pointer}` : file;
        }
        case 'env': return `env:${item.name}`;
        case 'other': return item.text;
    }
}

/** What the disk says, in words; nothing while it is being checked. */
function stateText(state: ObservedState | undefined): string | undefined {
    if (!state) return undefined;
    switch (state.state) {
        case 'found': return sizeText(state.size);
        case 'matches': return `${state.files.length}${state.more ? '+' : ''} file${state.files.length === 1 && !state.more ? '' : 's'}`;
        case 'value': return `= ${state.value}`;
        default: return state.reason;
    }
}

function sizeText(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A glyph for each kind, and a warning, in the warning colour, for what a run will not reach. */
function observedIcon(item: ObservedItem, state: ObservedState | undefined): vscode.ThemeIcon {
    if (state?.state === 'missing' || state?.state === 'refused') {
        return new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'));
    }
    switch (item.kind) {
        case 'file': return new vscode.ThemeIcon(item.glob ? 'files' : 'file');
        case 'json': return new vscode.ThemeIcon('json');
        case 'env': return new vscode.ThemeIcon('symbol-constant');
        case 'other': return new vscode.ThemeIcon('eye');
    }
}
