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

/** A model's elements (by their id in the model, `e1`) and the steps of the checked libraries. */
export interface Bindings {
    /** For each element, the steps implementing it. */
    steps: ReadonlyMap<string, LibraryStep[]>;
    /**
     * The elements without a step that an ambiguous step id may have meant, when that id's step
     * binds no other element: the runner reports the id (`V01E`), not them (`V04E`).
     */
    ambiguous: ReadonlySet<string>;
}

/**
 * Which steps implement which of the model's elements.
 *
 * An element with two steps is reported by the runner (`V02E`); it is kept here with both, so
 * the Outline can say so rather than pick one.
 */
export function bindSteps(
    modelName: string,
    localIds: readonly string[],
    steps: readonly LibraryStep[]
): Bindings {
    const exported = localIds.map(id => `${modelName}:${id}`);
    const local = (id: string): string => localIds[exported.indexOf(id)];
    const bound = new Map<string, LibraryStep[]>();
    const contested = new Set<string>();
    for (const step of steps) {
        const designated = new Set<string>();
        const ambiguous: string[] = [];
        for (const id of step.ids) {
            const found = candidates(id, modelName, exported);
            if (found.length === 1) designated.add(found[0]);
            else ambiguous.push(...found);
        }
        for (const id of designated) bound.set(local(id), [...(bound.get(local(id)) ?? []), step]);
        // A step bound by its other ids makes an ambiguous one redundant: what it may mean is unbound.
        if (designated.size !== 1) ambiguous.forEach(id => contested.add(local(id)));
    }
    return { steps: bound, ambiguous: new Set([...contested].filter(id => !bound.has(id))) };
}

/** Element kinds the runner requires a step for (`V04E`); the others take their status from below. */
const REQUIRED = new Set(['evidence', 'strategy']);

/**
 * What an Outline row says about its steps, or `undefined` for nothing.
 *
 * Nothing at all until a library is checked: without one there is no run to prepare for, and
 * "no step" on every row would be noise. After that, a required element without a step says so,
 * since the runner will refuse the model, and so does one with several, which it also refuses.
 * An element a step's ambiguous id may have meant says that instead, of whatever kind: the fix is
 * a longer id, not another step. The one step of an element that is in order is a row of its own
 * under it, and needs no note.
 */
export function stepNote(
    elementKind: string,
    steps: readonly LibraryStep[] | undefined,
    anyLibraryChecked: boolean,
    ambiguous = false
): string | undefined {
    if (!anyLibraryChecked) return undefined;
    const count = steps?.length ?? 0;
    if (count > 1) return `${count} steps`;
    if (count === 1) return undefined;
    if (ambiguous) return 'ambiguous step id';
    return REQUIRED.has(elementKind) ? 'no step' : undefined;
}

/** How the row of a step under its element reads: the function the runner will call. */
export function stepLabel(step: LibraryStep): string {
    return step.functionName ? `${step.functionName}()` : 'step';
}
