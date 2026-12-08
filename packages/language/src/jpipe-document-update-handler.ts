/**
 * Forgets a document that is not a file once its editor is closed.
 *
 * Langium keeps a document after its editor closes, which is right for a file: it is still on
 * disk, other files load it, and it is read again when it changes there. An Untitled editor,
 * `untitled:Untitled-1`, is gone once closed, and nothing would ever remove it: its models would
 * stay in the workspace index for the rest of the session, listed among the workspace's symbols
 * and offered as templates to implement. It is removed instead, as a deleted file is.
 */
import { URI } from 'langium';
import { DefaultDocumentUpdateHandler } from 'langium/lsp';
import type { TextDocumentChangeEvent } from 'vscode-languageserver';
import type { TextDocument } from 'vscode-languageserver-textdocument';

export class JpipeDocumentUpdateHandler extends DefaultDocumentUpdateHandler {

    didCloseDocument(change: TextDocumentChangeEvent<TextDocument>): void {
        const uri = URI.parse(change.document.uri);
        if (uri.scheme !== 'file') this.fireDocumentUpdate([], [uri]);
    }
}
