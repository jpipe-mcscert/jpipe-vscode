import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import type { JpipeLogger } from '../logger.js';
import type { ExclusionManager } from '../exclusions.js';
import { messageOf } from '../../shared/errors.js';
import {
    ambiguousNames,
    cursorAt,
    buildTree,
    fetchModels,
    modelAtLine,
    modelIcon,
    nodeForModel,
    showsModel,
    treeSignature,
    type GroupNode,
    type Model,
    type ModelNode,
    type ModelStatus,
    type Range,
    type TreeNode
} from './models-tree.js';
import { TreeLoader } from './tree-loader.js';

export const MODELS_VIEW_ID = 'jpipe.models';

/**
 * Whether `uri`, as the language server writes it, names the same file as `file`: both are
 * compared as the editor normalises them, since the server and the editor may spell one
 * differently (an encoded drive letter, say).
 */
export function sameFile(uri: string, file: string | vscode.Uri): boolean {
    return vscode.Uri.parse(uri).toString() === file.toString();
}

/** A range as the language server gives it, as the editor takes it. */
export function editorRange({ start, end }: Range): vscode.Range {
    return new vscode.Range(start.line, start.character, end.line, end.character);
}

/**
 * The Models view: every template and justification in the workspace, in the jPipe activity.
 *
 * The shape of the tree and the requests behind it are decided in `models-tree.ts`; this class
 * owns only what needs the editor — the `TreeDataProvider`, when to refresh, and following the
 * active editor.
 *
 * Refreshing is driven from this side, since the standard protocol has no "symbols changed"
 * notification. The triggers are the ones that can change the answer: `.jd` files created,
 * deleted or changed on disk, and edits to an open model. A refresh requested while the view is
 * hidden is only remembered, and made when the view is shown — there is no point keeping a tree
 * nobody is looking at up to date.
 *
 * The Errors and Excluded groups depend on things the server's symbols do not carry: the
 * diagnostics it has published, and the exclusion setting. When only those change, the models
 * already known are regrouped without asking the server again.
 */
export class ModelsView implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
    private readonly changeEmitter = new vscode.EventEmitter<undefined>();
    readonly onDidChangeTreeData = this.changeEmitter.event;

    private readonly currentModelEmitter = new vscode.EventEmitter<Model>();
    /**
     * The model in question changed: a different model's row was selected, by a click or by the
     * view following the editor. A group row changes nothing, so the last model stays current.
     */
    readonly onDidChangeCurrentModel = this.currentModelEmitter.event;
    private current: Model | undefined;

    private readonly view: vscode.TreeView<TreeNode>;
    private readonly disposables: vscode.Disposable[] = [];
    private tree: GroupNode[] = [];
    private models: Model[] = [];
    private ambiguous = new Set<string>();
    /**
     * The model of the row last selected, kept here rather than read from `view.selection`.
     *
     * After a full refresh VS Code resolves the selection only once it has fetched the selected
     * row again, top level first, so for a while a nested row — a model under its template, an
     * operand under its composition — reads as no selection at all. Following the editor in that
     * window would move the selection off the row just clicked.
     */
    private selectedKey: string | undefined;
    /**
     * Whether a cursor at this place keeps the current model: it is in an element the current
     * model's Outline lists, declared in another model, as an element of a composed or inherited
     * model is. Opening it from the Outline must not make its own model the current one.
     */
    private keepsCurrent: ((uri: vscode.Uri, position: vscode.Position) => boolean) | undefined;
    /** When this view was made, as the extension activated: what the first listing is timed from. */
    private readonly createdAt = performance.now();
    /** Whether the models have been listed once: only the first listing is timed at info. */
    private listedOnce = false;
    private readonly loader = new TreeLoader(
        () => this.load(),
        () => this.view.visible,
        () => this.changeEmitter.fire(undefined));

    constructor(
        private readonly client: LanguageClient,
        private readonly exclusions: ExclusionManager,
        private readonly logger: JpipeLogger
    ) {
        this.view = vscode.window.createTreeView(MODELS_VIEW_ID, {
            treeDataProvider: this,
            showCollapseAll: true
        });

        const watcher = vscode.workspace.createFileSystemWatcher('**/*.jd');
        this.disposables.push(
            this.view,
            this.changeEmitter,
            this.currentModelEmitter,
            watcher,
            watcher.onDidCreate(() => this.loader.scheduleRefresh()),
            watcher.onDidDelete(() => this.loader.scheduleRefresh()),
            // A file open in an editor has had its edits counted as they were made: saving it
            // changes nothing the server does not have. One changed on disk, closed, has not.
            watcher.onDidChange(uri => {
                if (!vscode.workspace.textDocuments.some(open => open.uri.toString() === uri.toString())) this.loader.scheduleRefresh();
            }),
            vscode.workspace.onDidChangeTextDocument(e => {
                if (e.document.languageId === 'jpipe' && e.contentChanges.length > 0) this.loader.scheduleRefresh();
            }),
            this.view.onDidChangeSelection(e => {
                // An empty selection is what a refresh in progress looks like; keep the last answer.
                const [node] = e.selection;
                if (node) this.selectedKey = node.type === 'model' ? node.model.key : undefined;
                if (node?.type === 'model' && node.model.key !== this.current?.key) {
                    this.current = node.model;
                    this.currentModelEmitter.fire(node.model);
                }
            }),
            this.view.onDidChangeVisibility(e => {
                if (e.visible && this.loader.isStale) this.refresh();
                else if (e.visible) void this.revealActiveModel();
            }),
            vscode.languages.onDidChangeDiagnostics(e => {
                if (e.uris.some(uri => uri.path.endsWith('.jd'))) this.regroup();
            }),
            exclusions.onDidChange(() => this.regroup()),
            vscode.window.onDidChangeActiveTextEditor(() => void this.revealActiveModel()),
            vscode.window.onDidChangeTextEditorSelection(e => {
                if (e.textEditor === vscode.window.activeTextEditor) void this.revealActiveModel();
            })
        );
    }

    /** Ask the server again, now if the view is showing, otherwise the next time it is. */
    refresh(): void {
        this.loader.refresh();
    }

    private async load(): Promise<void> {
        try {
            const started = performance.now();
            await this.client.start();
            const asked = performance.now();
            this.models = await fetchModels((method, params) => this.client.sendRequest(method, params));
            this.logTiming(started, asked);
            this.ambiguous = ambiguousNames(this.models);
            // The model on show may have moved in its file: keep it as the server now places it.
            const key = this.current?.key;
            this.current = this.models.find(m => m.key === key) ?? this.current;
            this.tree = buildTree(this.models, this.status());
            this.view.message = undefined;
            // With no model there is nothing to outline or run: the other two views step aside
            // and leave the activity to the welcome text, which says how to write a first one.
            void vscode.commands.executeCommand('setContext', 'jpipe.noModels', this.models.length === 0);
        } catch (err: unknown) {
            this.logger.error(`Could not list the workspace's models: ${messageOf(err)}`);
            this.view.message = 'Could not list the models — see the jPipe output channel.';
        }
    }

    /**
     * How long listing the models took, split between waiting for the language server to start and
     * waiting for its answers: the first time at info, since it is what the window opens with.
     */
    private logTiming(started: number, asked: number): void {
        const now = performance.now();
        const split = `${Math.round(asked - started)} ms waiting for the language server, ${Math.round(now - asked)} ms for its answers`;
        if (this.listedOnce) {
            this.logger.debug(`Models: ${this.models.length} listed (${split}).`);
            return;
        }
        this.listedOnce = true;
        this.logger.info(`Models: ${this.models.length} listed ${Math.round(now - this.createdAt)} ms after the extension activated (${split}).`);
    }

    /**
     * Rebuild the groups from the models already known — for a change the server's symbols do not see.
     *
     * Diagnostics are published again on every open and every edit, most often unchanged. A full
     * refresh costs the view its rows for a moment, so it is only made when the groups differ.
     */
    private regroup(): void {
        if (this.models.length === 0) return;
        const tree = buildTree(this.models, this.status());
        if (treeSignature(tree) === treeSignature(this.tree)) return;
        this.tree = tree;
        this.changeEmitter.fire(undefined);
    }

    /** Only this extension's own diagnostics count: another linter's opinion of a `.jd` file is not a build failure. */
    private status(): ModelStatus {
        return {
            isExcluded: uri => this.exclusions.isExcluded(vscode.Uri.parse(uri)),
            errorLines: uri => (this.client.diagnostics?.get(vscode.Uri.parse(uri)) ?? [])
                .filter(d => d.severity === vscode.DiagnosticSeverity.Error)
                .map(d => d.range.start.line)
        };
    }

    async getChildren(node?: TreeNode): Promise<TreeNode[]> {
        if (node) return node.children;
        // Being asked means someone is looking; no need to fire a change for the answer.
        await this.loader.loaded();
        // The first paint is the moment the view becomes visible, so it is also the first moment
        // there is anything to reveal.
        setTimeout(() => void this.revealActiveModel(), 0);
        return this.tree;
    }

    getParent(node: TreeNode): TreeNode | undefined {
        return node.type === 'model' ? node.parent : undefined;
    }

    getTreeItem(node: TreeNode): vscode.TreeItem {
        if (node.type === 'group') {
            // Excluded starts folded: it is there to be found, not to be read every time.
            const item = new vscode.TreeItem(node.label, node.id === 'excluded'
                ? vscode.TreeItemCollapsibleState.Collapsed
                : vscode.TreeItemCollapsibleState.Expanded);
            item.id = node.id;
            item.description = String(node.children.length);
            item.contextValue = `jpipe.group.${node.id}`;
            return item;
        }
        return this.modelItem(node);
    }

    private modelItem(node: ModelNode): vscode.TreeItem {
        const { model } = node;
        const uri = vscode.Uri.parse(model.uri);
        const item = new vscode.TreeItem(
            model.name,
            node.children.length > 0
                ? vscode.TreeItemCollapsibleState.Collapsed
                : vscode.TreeItemCollapsibleState.None
        );
        item.id = node.id;
        // Set so that file decorations apply — notably the exclusion badge, which marks a model
        // whose file jPipe is not validating without this view having to know about exclusions.
        item.resourceUri = uri;
        const path = vscode.workspace.asRelativePath(uri);
        // Codicons rather than shipped SVGs, so they follow the theme and take the tints below.
        item.iconPath = new vscode.ThemeIcon(modelIcon(model), new vscode.ThemeColor(this.iconColor(node)));
        // Kept short: the file and the operator are in the tooltip, and the icon already says
        // which operator. The file shows here only when another model has the same name.
        const facts = [
            ...(node.errors === undefined ? [] : [`${node.errors} error${node.errors === 1 ? '' : 's'}`]),
            ...(this.ambiguous.has(model.name) ? [path] : [])
        ];
        item.description = facts.length > 0 ? facts.join(' · ') : undefined;
        const kind = model.kind === 'template' ? 'Template' : 'Justification';
        item.tooltip = new vscode.MarkdownString(
            `**${kind}** \`${model.name}\`` +
            (node.parentName ? ` implements \`${node.parentName}\`` : '') +
            (model.operator ? ` — composed by \`${model.operator}\`` : '') +
            `\n\n${path}`
        );
        // `.excluded` lets the row's menu offer Include rather than Exclude on this row,
        // which the editor decides from the file's path — a key a tree row does not set.
        item.contextValue = `jpipe.model.${model.kind}${this.exclusions.isExcluded(uri) ? '.excluded' : ''}`;
        item.command = {
            command: 'vscode.open',
            title: 'Open',
            arguments: [uri, { selection: this.selectionOf(model), preserveFocus: false }]
        };
        return item;
    }

    /**
     * Red in Errors, greyed in Excluded, and otherwise the model's own colour: one for templates,
     * one for justifications, one for compositions. All three are contributed by the extension, so
     * a theme or `workbench.colorCustomizations` can change them. By default templates and
     * justifications wear the editor's interface and class colours, as they do in the Outline and
     * Go to Symbol, and compositions its function colour — an operator applied to models being a
     * call, which is how Show Call Hierarchy presents them.
     */
    private iconColor(node: ModelNode): string {
        if (node.errors !== undefined) return 'list.errorForeground';
        if (node.parent.type === 'group' && node.parent.id === 'excluded') return 'disabledForeground';
        if (node.model.operator !== undefined) return 'jpipe.compositionIconForeground';
        return node.model.kind === 'template' ? 'jpipe.templateIconForeground' : 'jpipe.justificationIconForeground';
    }

    private selectionOf(model: Model): vscode.Range {
        return editorRange(cursorAt(model.selection));
    }

    /**
     * The models as the server has them now, asked again if anything changed since the last
     * answer, whether or not the view is showing: a command reaches a model through here before
     * the jPipe activity has ever been opened.
     */
    async freshModels(): Promise<readonly Model[]> {
        // A change still waiting out its debounce counts as one: a command that runs right after
        // an edit or a new file must see it, not the list from before it.
        this.loader.flush();
        await this.loader.loaded();
        return this.models;
    }

    /** The models as of the last refresh. */
    get knownModels(): readonly Model[] {
        return this.models;
    }

    /** The model last selected in the view, if any. */
    get currentModel(): Model | undefined {
        return this.current;
    }

    /** The model selected in the view, if a model row is selected. */
    get selectedModel(): Model | undefined {
        const node = this.view.selection[0];
        return node?.type === 'model' ? node.model : undefined;
    }

    /** `keeps` says where a cursor keeps the current model rather than select the one it is in. */
    keepCurrentWhen(keeps: (uri: vscode.Uri, position: vscode.Position) => boolean): void {
        this.keepsCurrent = keeps;
    }

    /** Open the file declaring a model with the cursor on its name. */
    async openModel(target: ModelNode | Model): Promise<void> {
        const model = 'model' in target ? target.model : target;
        await vscode.window.showTextDocument(vscode.Uri.parse(model.uri), {
            selection: this.selectionOf(model)
        });
    }

    /**
     * Select the model the cursor is in, the way the Explorer selects the active file, unless the
     * cursor is in an element the current model lists (`keepCurrentWhen`).
     *
     * Never takes focus — it follows the editor, it does not compete with it — and does nothing
     * while the view is hidden, because revealing would open the jPipe activity on every cursor
     * move in a `.jd` file.
     */
    private async revealActiveModel(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!this.view.visible || editor?.document.languageId !== 'jpipe') return;
        const inFile = this.models.filter(m => sameFile(m.uri, editor.document.uri));
        const model = modelAtLine(inFile, editor.selection.active.line);
        if (!model || this.selectedKey === model.key || showsModel(this.view.selection[0], model.key)) return;
        if (this.current && this.keepsCurrent?.(editor.document.uri, editor.selection.active)) return;
        const node = nodeForModel(this.tree, model.key);
        if (!node) return;
        try {
            await this.view.reveal(node, { select: true, focus: false, expand: false });
        } catch {
            // The tree moved under us (a refresh landed mid-reveal). The next cursor move retries.
        }
    }

    dispose(): void {
        this.loader.dispose();
        for (const d of this.disposables) d.dispose();
    }
}
