/**
 * Which step of the checked libraries implements which element of a model — as the runner would
 * decide it, worked out ahead of a run so the Outline can show it.
 *
 * The rules are jpipe-runner's (its ADR-0007, "Binding: how an id designates an element" in its
 * authoring guide). An element answers to the id the compiler exports, `release:e1` for `e1` in
 * `justification release`, and to its aliases, the ids an operator merged into it, exported the
 * same way. A step id designates it by the first rule that matches:
 *
 * 1. **exact** — it is the element's id, or one of its aliases;
 * 2. **qualified** — it is `<justification>:<id>`, `<id>` being exact;
 * 3. **suffix** — it is a strictly shorter tail, cut at `:`, of the element's id or of an alias. A
 *    tail that ends the ids of several elements designates none of them: the runner reports it
 *    (`V01E`). One that ends several ids of a single element designates it.
 *
 * An id that designates no element is no problem: a library may implement more than one model, and
 * its step is left out of this one (jpipe-runner ADR-0041).
 *
 * An inherited element is exported the same way, under its qualified id: `release:lib:T:e1` for
 * `e1` of a template `T` loaded as `lib`, so a step written for `e1` reaches it by the suffix rule.
 * A step written for a model a composition is built from reaches the composed element by an alias:
 * `a:e` for the `unified_0` that `assemble(a, b)` merged it into.
 *
 * The elements and their aliases are the language server's (`jpipe/modelContents`), so this sees a
 * composed model as the compiler builds it, as last saved. It is an indication, not the runner's
 * verdict: the runner, which has the compiled model, remains the authority.
 */
import type { Observed, StepKind } from './library-scan.js';

/** A step of a checked library, as the binding needs it. */
export interface LibraryStep {
    kind: StepKind;
    ids: readonly string[];
    functionName?: string;
    /** The library file declaring it. */
    libraryUri: string;
    /** Zero-based line of its decorator. */
    line: number;
    /** What it declares it observes, as the library scan read it. */
    observes?: readonly Observed[];
}

/**
 * An element as a step id designates it: the ids it answers to, as the compiler exports them, its
 * own first and then its aliases. A lone string is an element without aliases.
 */
export type ExportedIds = string | readonly [id: string, ...aliases: string[]];

const idsOf = (element: ExportedIds): readonly string[] => typeof element === 'string' ? [element] : element;

/** Whether `stepId` is a strictly shorter tail of `id`, cut at `:`. */
const isTail = (stepId: string, id: string): boolean => id.length > stepId.length && id.endsWith(`:${stepId}`);

/**
 * The elements a step id may designate among `elements`, each by its own exported id: none, the
 * one it designates, or, for a tail several of them share, all of those, of which it designates none.
 */
export function candidates(stepId: string, modelName: string, elements: readonly ExportedIds[]): string[] {
    const matching = (matches: (id: string) => boolean): string[] =>
        elements.filter(element => idsOf(element).some(matches)).map(element => idsOf(element)[0]);
    const exact = matching(id => id === stepId);
    if (exact.length) return exact;
    const qualified = matching(id => `${modelName}:${id}` === stepId);
    if (qualified.length) return qualified;
    return matching(id => isTail(stepId, id));
}

/** The element a step id designates among `elements`, by its own exported id, if exactly one. */
export function designates(stepId: string, modelName: string, elements: readonly ExportedIds[]): string | undefined {
    const found = candidates(stepId, modelName, elements);
    return found.length === 1 ? found[0] : undefined;
}

/** An element of the model, by its id in the model (`e1`), with the ids merged into it. */
export type ModelElementIds = string | { readonly id: string; readonly aliases?: readonly string[] };

/** A step whose ids designate several elements (`V03E`), so it binds none of them. */
export interface DivergentStep {
    step: LibraryStep;
    /** The elements its ids designate, by their id in the model. */
    elements: readonly string[];
}

/** A step id that is a tail of several elements' ids, so it designates none of them (`V01E`). */
export interface AmbiguousId {
    step: LibraryStep;
    id: string;
    /** The elements it may mean, by their id in the model. */
    elements: readonly string[];
}

/** A model's elements (by their id in the model, `e1`) and the steps of the checked libraries. */
export interface Bindings {
    /** For each element, the steps implementing it: those whose ids designate it and no other. */
    steps: ReadonlyMap<string, LibraryStep[]>;
    /** For each element, the steps whose ids designate it among others, which bind it not. */
    divergent: ReadonlyMap<string, DivergentStep[]>;
    /**
     * For each element, the ambiguous ids the runner refuses that concern it: those of its own step,
     * and, when it has none, those that may mean it and whose step binds no element, for which the
     * runner reports the id (`V01E`), not the element (`V04E`).
     */
    ambiguous: ReadonlyMap<string, AmbiguousId[]>;
}

/** What the binding says about one element. */
export interface ElementBinding {
    steps: readonly LibraryStep[];
    divergent: readonly DivergentStep[];
    ambiguous: readonly AmbiguousId[];
}

const add = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
    map.set(key, [...(map.get(key) ?? []), value]);
};

/**
 * What `step`'s ids designate among `exported` (the compiler's ids and aliases): the elements, by
 * their id in the model (`local`), and the ids that may mean several, which designate none.
 */
function resolveIds(
    step: LibraryStep,
    modelName: string,
    exported: readonly ExportedIds[],
    local: (id: string) => string
): { elements: string[]; unclear: AmbiguousId[] } {
    const designated = new Set<string>();
    const unclear: AmbiguousId[] = [];
    for (const id of step.ids) {
        const found = candidates(id, modelName, exported).map(local);
        if (found.length === 1) designated.add(found[0]);
        else if (found.length > 1) unclear.push({ step, id, elements: found });
    }
    return { elements: [...designated], unclear };
}

/**
 * Which steps implement which of the model's elements, as the runner binds them, one to one.
 *
 * An element with two steps is reported by the runner (`V02E`), a step whose ids designate two
 * elements too (`V03E`), and an id that may mean two (`V01E`); all are kept here, so the Outline
 * can say so rather than pick one.
 */
export function bindSteps(
    modelName: string,
    elements: readonly ModelElementIds[],
    steps: readonly LibraryStep[]
): Bindings {
    const qualify = (id: string): string => `${modelName}:${id}`;
    const exported: ExportedIds[] = elements.map(element => typeof element === 'string'
        ? qualify(element)
        : [qualify(element.id), ...(element.aliases ?? []).map(qualify)]);
    const localIds = new Map(elements.map(element => typeof element === 'string' ? element : element.id).map(id => [qualify(id), id]));
    const local = (id: string): string => localIds.get(id)!;
    const bound = new Map<string, LibraryStep[]>();
    const divergent = new Map<string, DivergentStep[]>();
    const ambiguous = new Map<string, AmbiguousId[]>();
    const contested = new Map<string, AmbiguousId[]>();
    for (const step of steps) {
        const { elements, unclear } = resolveIds(step, modelName, exported, local);
        if (elements.length === 1) {
            add(bound, elements[0], step);
            // The runner refuses the id all the same, on the element the step binds.
            unclear.forEach(a => add(ambiguous, elements[0], a));
        } else {
            for (const id of elements) add(divergent, id, { step, elements });
            for (const a of unclear) a.elements.forEach(id => add(contested, id, a));
        }
    }
    // What a step that binds nothing may mean is unbound, unless another step binds it.
    for (const [id, ids] of contested) if (!bound.has(id)) ids.forEach(a => add(ambiguous, id, a));
    return { steps: bound, divergent, ambiguous };
}

/** What `bindings` say about the element `id`. */
export function bindingOf(bindings: Bindings, id: string): ElementBinding {
    return {
        steps: bindings.steps.get(id) ?? [],
        divergent: bindings.divergent.get(id) ?? [],
        ambiguous: bindings.ambiguous.get(id) ?? []
    };
}

/**
 * The steps listed under an element, each once: those implementing it, then those whose ids
 * designate it among others or may mean it, so that the function to fix is one click away.
 */
export function stepsUnder(binding: ElementBinding): LibraryStep[] {
    return [...new Set([...binding.steps, ...binding.divergent.map(d => d.step), ...binding.ambiguous.map(a => a.step)])];
}

/**
 * Why the runner refuses `step` as far as `binding`'s element is concerned, for its tooltip, or
 * `undefined` when it implements the element.
 */
export function stepProblem(binding: ElementBinding, step: LibraryStep): string | undefined {
    const divergent = binding.divergent.find(d => d.step === step);
    if (divergent) {
        return `Its ids designate ${divergent.elements.join(', ')}, so it implements none of them: write one step for each`;
    }
    const unclear = binding.ambiguous.filter(a => a.step === step);
    if (unclear.length) {
        return unclear.map(a => `Its id "${a.id}" may mean ${a.elements.join(', ')}: use a longer id`).join('\n');
    }
    return undefined;
}

/** Element kinds the runner requires a step for (`V04E`); the others take their status from below. */
const REQUIRED = new Set(['evidence', 'strategy']);

/**
 * What an Outline row says about its steps, or `undefined` for nothing.
 *
 * Nothing at all until a library is checked: without one there is no run to prepare for, and
 * "no step" on every row would be noise. After that, what the runner will refuse, in this order:
 * an element several steps claim; one a step designates along with others, of whatever kind,
 * since the runner refuses the step even when another binds the element; one whose step has an
 * ambiguous id, or that such an id may mean, of whatever kind, whose fix is a longer id, not
 * another step; and a required element without a step. The one step of an element that is in
 * order is a row of its own under it, and needs no note.
 */
export function stepNote(
    elementKind: string,
    binding: ElementBinding | undefined,
    anyLibraryChecked: boolean
): string | undefined {
    if (!anyLibraryChecked) return undefined;
    const count = binding?.steps.length ?? 0;
    if (count > 1) return `${count} steps`;
    if (binding?.divergent.length) return `step for ${binding.divergent[0].elements.length} elements`;
    if (binding?.ambiguous.length) return 'ambiguous step id';
    if (count === 1) return undefined;
    return REQUIRED.has(elementKind) ? 'no step' : undefined;
}

/** How the row of a step under its element reads: the function the runner will call. */
export function stepLabel(step: LibraryStep): string {
    return step.functionName ? `${step.functionName}()` : 'step';
}
