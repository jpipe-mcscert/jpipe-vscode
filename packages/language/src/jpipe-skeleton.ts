/**
 * The smallest model that builds, written once for every feature that starts one.
 *
 * A justification is evidence supporting a strategy supporting a conclusion, and a template is the
 * same with an `@support` where the evidence would be, since a template must have one. Starting
 * from something that builds keeps a model out of the Problems panel the moment it exists. The
 * lines are laid out as the formatter lays them out, so format-on-save has nothing to say.
 *
 * Three features write it: completion in an empty file or an empty body, the quick fixes for an
 * empty file and for a model without a conclusion, and the Models view's New Justification… and
 * New Template…, which import it from this package. One renderer, so the three cannot drift.
 *
 * Pure text: no AST, no services, nothing the extension host would rather not bundle.
 */

export type SkeletonKind = 'justification' | 'template';

/**
 * How the parts the author is meant to replace are written.
 *
 * `index` is a tab-stop number. An id is written once as a declaration and again in each relation
 * using it, under the same index, so a snippet mirrors a renamed id into its relations.
 */
export interface SkeletonText {
    id(index: number, stem: string): string;
    label(index: number, word: string): string;
}

/** Tab stops on the ids and the labels, for an editor that inserts snippets. */
export const SNIPPET_TEXT: SkeletonText = {
    id: (index, stem) => `\${${index}:${stem}}`,
    label: (index, word) => `\${${index}:${word}}`
};

/**
 * Plain text with the labels left empty, for an edit applied as it is.
 *
 * Empty on purpose, as every quick fix writes a label: it is the one part the author has to
 * write, and a placeholder applied without tab stops would read as though the model already said
 * something. Each empty label is reported until it is written, which is the reminder.
 */
export const UNLABELLED_TEXT: SkeletonText = {
    id: (_index, stem) => stem,
    label: () => ''
};

/** The keyword column, padded to the widest keyword so the ids line up. */
const COLUMN = 'conclusion'.length;
const pad = (keyword: string): string => keyword.padEnd(COLUMN);

/**
 * The declarations and relations of a minimal model, one per line, without indentation.
 *
 * Tab stops are numbered from `first`, leaving the numbers before it to the caller (a model's
 * name, for one).
 */
export function skeletonBody(kind: SkeletonKind, text: SkeletonText, first = 1): string[] {
    const leaf = text.id(first, 'e');
    const strategy = text.id(first + 2, 's');
    const conclusion = text.id(first + 4, 'c');
    return [
        `${pad(kind === 'template' ? '@support' : 'evidence')} ${leaf} is "${text.label(first + 1, 'Evidence')}"`,
        `${pad('strategy')} ${strategy} is "${text.label(first + 3, 'Strategy')}"`,
        `${pad('conclusion')} ${conclusion} is "${text.label(first + 5, 'Conclusion')}"`,
        `${leaf} supports ${strategy}`,
        `${strategy} supports ${conclusion}`
    ];
}

/** A whole minimal model named `name`, body indented by four spaces, ending with a newline. */
export function modelSkeleton(kind: SkeletonKind, name: string, text: SkeletonText, first = 1): string {
    return [
        `${kind} ${name} {`,
        ...skeletonBody(kind, text, first).map(line => `    ${line}`),
        '}',
        ''
    ].join('\n');
}

/**
 * A model name for a file: its base name in Pascal case, `release-signoff.jd` → `ReleaseSignoff`,
 * else the kind's own, `Justification`. Never one of `taken`: a counter follows a name in use.
 *
 * Pascal case is also what keeps the name legal. Every keyword of the grammar is lower case and
 * keywords are matched as written, so a name starting with a capital cannot be read as one.
 */
export function modelNameFor(fileName: string, kind: SkeletonKind, taken: Iterable<string> = []): string {
    const stem = fileName.replace(/^.*[/\\]/, '').replace(/\.[^.]*$/, '');
    const words = stem.split(/[^A-Za-z0-9]+/).filter(word => word.length > 0);
    const derived = words.map(word => word[0].toUpperCase() + word.slice(1)).join('');
    const base = /^[A-Z]/.test(derived) ? derived : kind[0].toUpperCase() + kind.slice(1) + derived;

    const used = new Set(taken);
    if (!used.has(base)) return base;
    for (let n = 2; ; n++) {
        if (!used.has(`${base}${n}`)) return `${base}${n}`;
    }
}
