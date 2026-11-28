/**
 * Which step of the checked libraries implements which element of a model — as the runner would
 * decide it, worked out ahead of a run so the Outline can show it.
 *
 * The rules are jpipe-runner's (its ADR-0007, "Binding: how an id designates an element" in its
 * authoring guide). An element's id is the one the compiler exports, `release:e1` for `e1` in
 * `justification release`, and a step id designates it by the first rule that matches:
 *
 * 1. **exact** — it is the element's id;
 * 2. **qualified** — it is `<justification>:<element id>`;
 * 3. **suffix** — it is a strictly shorter tail of the element's id, cut at `:`. A tail shared by
 *    two elements designates neither: the runner reports it (`V01E`).
 *
 * An id that designates no element is no problem: a library may implement more than one model, and
 * its step is left out of this one (jpipe-runner ADR-0041).
 *
 * An inherited element is exported the same way, under its qualified id: `release:lib:T:e1` for
 * `e1` of a template `T` loaded as `lib`, so a step written for `e1` reaches it by the suffix rule.
 *
 * This is an indication, not the runner's verdict. It does not see the elements a composition
 * produces, the aliases the compiler adds, or how the compiler flattens an override made by a
 * template in the middle of a chain; the runner, which has the compiled model, remains the
 * authority.
 */
import type { StepKind } from './library-scan.js';

/** A step of a checked library, as the binding needs it. */
export interface LibraryStep {
    kind: StepKind;
    ids: readonly string[];
    functionName?: string;
    /** The library file declaring it. */
    libraryUri: string;
    /** Zero-based line of its decorator. */
    line: number;
}

/**
 * The elements a step id may designate among `elementIds` (the compiler's ids): none, the one it
 * designates, or, for a tail several of them share, all of those, of which it designates none.
 */
export function candidates(stepId: string, modelName: string, elementIds: readonly string[]): string[] {
    if (elementIds.includes(stepId)) return [stepId];
    const qualified = elementIds.find(id => `${modelName}:${id}` === stepId);
    if (qualified) return [qualified];
    return elementIds.filter(id => id.length > stepId.length && id.endsWith(`:${stepId}`));
}

/** The element a step id designates among `elementIds` (the compiler's ids), if exactly one. */
export function designates(stepId: string, modelName: string, elementIds: readonly string[]): string | undefined {
    const found = candidates(stepId, modelName, elementIds);
    return found.length === 1 ? found[0] : undefined;
}

/** A step whose ids designate several elements (`V03E`), so it binds none of them. */
export interface DivergentStep {
    step: LibraryStep;
    /** The elements its ids designate, by their id in the model. */
    elements: readonly string[];
}

/** A model's elements (by their id in the model, `e1`) and the steps of the checked libraries. */
export interface Bindings {
    /** For each element, the steps implementing it: those whose ids designate it and no other. */
    steps: ReadonlyMap<string, LibraryStep[]>;
    /** For each element, the steps whose ids designate it among others, which bind it not. */
    divergent: ReadonlyMap<string, DivergentStep[]>;
    /**
     * The elements without a step that an ambiguous step id may have meant, when that id's step
     * binds no element: the runner reports the id (`V01E`), not them (`V04E`).
     */
    ambiguous: ReadonlySet<string>;
}

/** What the binding says about one element. */
export interface ElementBinding {
    steps: readonly LibraryStep[];
    divergent: readonly DivergentStep[];
    ambiguous: boolean;
}

/**
 * Which steps implement which of the model's elements, as the runner binds them, one to one.
 *
 * An element with two steps is reported by the runner (`V02E`), and a step whose ids designate
 * two elements too (`V03E`); both are kept here, so the Outline can say so rather than pick one.
 */
export function bindSteps(
    modelName: string,
    localIds: readonly string[],
    steps: readonly LibraryStep[]
): Bindings {
    const exported = localIds.map(id => `${modelName}:${id}`);
    const local = (id: string): string => localIds[exported.indexOf(id)];
    const bound = new Map<string, LibraryStep[]>();
    const divergent = new Map<string, DivergentStep[]>();
    const contested = new Set<string>();
    for (const step of steps) {
        const designated = new Set<string>();
        const ambiguous: string[] = [];
        for (const id of step.ids) {
            const found = candidates(id, modelName, exported);
            if (found.length === 1) designated.add(local(found[0]));
            else ambiguous.push(...found.map(local));
        }
        const elements = [...designated];
        if (elements.length === 1) {
            bound.set(elements[0], [...(bound.get(elements[0]) ?? []), step]);
        } else {
            // A step bound by its other ids makes an ambiguous one redundant: what it may mean is unbound.
            ambiguous.forEach(id => contested.add(id));
            for (const id of elements) divergent.set(id, [...(divergent.get(id) ?? []), { step, elements }]);
        }
    }
    return { steps: bound, divergent, ambiguous: new Set([...contested].filter(id => !bound.has(id))) };
}

/** What `bindings` say about the element `id`. */
export function bindingOf(bindings: Bindings, id: string): ElementBinding {
    return {
        steps: bindings.steps.get(id) ?? [],
        divergent: bindings.divergent.get(id) ?? [],
        ambiguous: bindings.ambiguous.has(id)
    };
}

/**
 * The steps listed under an element: those implementing it, then those whose ids designate it
 * among others, so that the function to split is one click away.
 */
export function stepsUnder(binding: ElementBinding): LibraryStep[] {
    return [...binding.steps, ...binding.divergent.map(d => d.step)];
}

/** Element kinds the runner requires a step for (`V04E`); the others take their status from below. */
const REQUIRED = new Set(['evidence', 'strategy']);

/**
 * What an Outline row says about its steps, or `undefined` for nothing.
 *
 * Nothing at all until a library is checked: without one there is no run to prepare for, and
 * "no step" on every row would be noise. After that, what the runner will refuse, in this order:
 * an element several steps claim; one a step designates along with others, of whatever kind,
 * since the runner refuses the step even when another binds the element; one a step's ambiguous id
 * may have meant, of whatever kind, whose fix is a longer id, not another step; and a required
 * element without a step. The one step of an element that is in order is a row of its own under
 * it, and needs no note.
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
    if (count === 1) return undefined;
    if (binding?.ambiguous) return 'ambiguous step id';
    return REQUIRED.has(elementKind) ? 'no step' : undefined;
}

/** How the row of a step under its element reads: the function the runner will call. */
export function stepLabel(step: LibraryStep): string {
    return step.functionName ? `${step.functionName}()` : 'step';
}
