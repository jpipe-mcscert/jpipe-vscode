/**
 * "Add justification 'ReleaseSignoff'" and "Add template 'ReleaseSignoff'": starting a file that
 * declares nothing.
 *
 * A new `.jd` file is empty, and the compiler refuses an empty file. What it needs is a model, so
 * that is the fix: the same minimal model New Justification… writes, named after the file, with
 * the labels left for the author.
 *
 * Offered only for a file that holds nothing but blanks and comments. `no-empty-unit` is also
 * reported for a file whose text does not parse at all, such as a misspelt keyword, and a model
 * added after that text would not parse either: the fix there is the author's.
 */
import { CodeActionKind, type CodeAction } from 'vscode-languageserver';
import { JpipeIssue } from '../jpipe-diagnostic-codes.js';
import { UNLABELLED_TEXT, modelNameFor, modelSkeleton } from '../jpipe-skeleton.js';
import { quickFix } from './types.js';

export const addModel = quickFix<typeof JpipeIssue.NoEmptyUnit>({
    id: 'add-model',
    codes: [JpipeIssue.NoEmptyUnit],

    create(context): CodeAction[] {
        const textDocument = context.document.textDocument;
        const text = textDocument.getText();
        const lexed = context.services.parser.Lexer.tokenize(text);
        if (lexed.tokens.length > 0 || lexed.errors.length > 0) return [];

        // A file of blanks is replaced outright; comments stay, and the model follows them after
        // one blank line, whatever blank lines ended the file.
        const kept = text.trimEnd();
        const start = textDocument.positionAt(kept.length);
        const end = textDocument.positionAt(text.length);
        const separator = kept.length > 0 ? '\n\n' : '';

        return (['justification', 'template'] as const).map((kind, index) => {
            const name = modelNameFor(context.document.uri.path, kind);
            return {
                title: `Add ${kind} '${name}'`,
                kind: CodeActionKind.QuickFix,
                isPreferred: index === 0,
                edit: {
                    changes: {
                        [context.document.uri.toString()]: [{
                            range: { start, end },
                            newText: separator + modelSkeleton(kind, name, UNLABELLED_TEXT)
                        }]
                    }
                }
            };
        });
    }
});
