/**
 * "Add a conclusion to 'J'", and, for a model with nothing in it yet, "Fill 'J' with a minimal
 * argument".
 *
 * A model without a conclusion is the state every model starts in, and the one the compiler
 * refuses first. An empty body is the extreme case: `justification J { }` does not even parse, and
 * the minimal argument (evidence or an `@support`, a strategy, a conclusion, and the two relations
 * between them) is what most authors write next anyway. It comes from the same skeleton New
 * Justification… writes, with the labels left for the author.
 *
 * In a model that has elements, the conclusion is added alone, supported by the model's top
 * strategy when there is exactly one, a strategy that supports nothing yet. With several there is
 * no telling which one the argument ends on, and a guess would be wired silently; `add-supporter`
 * then offers the missing strategy.
 *
 * Not offered for a model that implements a template or is built by an operator: its conclusion
 * is the parent's or the operator's, and one of its own would be discarded by the compiler. The
 * model to fix there is the template, which this reports on as well.
 */
import { CodeActionKind, type CodeAction, type TextEdit } from 'vscode-languageserver';
import { isJustification, isRelation, isStrategy, isTemplate, type Justification, type Template } from '../generated/ast.js';
import { nodeForDiagnostic } from '../jpipe-ast-context.js';
import { JpipeIssue } from '../jpipe-diagnostic-codes.js';
import { findElementInsertion, findRelationInsertion, insertAfterEdit, insertDeclarationsEdit } from '../jpipe-edits.js';
import { freshLocalId, renderElement, renderRelation } from '../jpipe-render.js';
import { UNLABELLED_TEXT, skeletonBody } from '../jpipe-skeleton.js';
import { getLocalElements, qualifiedIdText } from '../jpipe-utils.js';
import { quickFix, type JpipeActionContext } from './types.js';

export const addConclusion = quickFix<typeof JpipeIssue.ConclusionPresent>({
    id: 'add-conclusion',
    codes: [JpipeIssue.ConclusionPresent],

    create(context, diagnostic, data): CodeAction[] {
        let node = nodeForDiagnostic(context.document, diagnostic);
        while (node && !isJustification(node) && !isTemplate(node)) node = node.$container;
        const model = node as Justification | Template | undefined;
        if (!model || model.id !== data.id || model.parent || model.composition) return [];

        return model.contents
            ? conclusionFor(context, model)
            : [
                action(context, `Fill '${model.id}' with a minimal argument`, true,
                    insertDeclarationsEdit(context.document, model, skeletonBody(isTemplate(model) ? 'template' : 'justification', UNLABELLED_TEXT))),
                action(context, `Add a conclusion to '${model.id}'`, false,
                    insertDeclarationsEdit(context.document, model, [renderElement('conclusion', 'c', '')]))
            ].filter((each): each is CodeAction => each !== undefined);
    }
});

/** The conclusion for a model with elements: alone, or supported by its one top strategy. */
function conclusionFor(context: JpipeActionContext, model: Justification | Template): CodeAction[] {
    const id = freshLocalId(model, 'c');
    const declaration = renderElement('conclusion', id, '');
    const top = topStrategies(model);
    if (top.length !== 1) {
        const alone = action(context, `Add a conclusion to '${model.id}'`, true,
            insertDeclarationsEdit(context.document, model, [declaration]));
        return alone ? [alone] : [];
    }

    const strategy = qualifiedIdText(top[0].id);
    const relation = renderRelation(strategy, id);
    const declarationAt = findElementInsertion(context.document, model);
    const relationAt = findRelationInsertion(context.document, model);
    if (!declarationAt || !relationAt) return [];
    // With no relations yet, both anchor to the same spot, and two insertions at one position
    // have no defined order between them: they become one.
    const samePlace = declarationAt.position.line === relationAt.position.line
        && declarationAt.position.character === relationAt.position.character;
    const edits = samePlace
        ? [insertAfterEdit(declarationAt, [declaration, relation])]
        : [insertAfterEdit(declarationAt, [declaration]), insertAfterEdit(relationAt, [relation])];
    return [{
        title: `Add a conclusion to '${model.id}', supported by '${strategy}'`,
        kind: CodeActionKind.QuickFix,
        isPreferred: true,
        edit: { changes: { [context.document.uri.toString()]: edits } }
    }];
}

/** The model's strategies that support nothing yet. */
function topStrategies(model: Justification | Template) {
    const supporting = new Set((model.contents?.rels ?? []).filter(isRelation).map(relation => relation.from?.ref));
    return getLocalElements(model).filter(isStrategy).filter(strategy => !supporting.has(strategy));
}

function action(context: JpipeActionContext, title: string, isPreferred: boolean, edit: TextEdit | undefined): CodeAction | undefined {
    return edit && {
        title,
        kind: CodeActionKind.QuickFix,
        isPreferred,
        edit: { changes: { [context.document.uri.toString()]: [edit] } }
    };
}
