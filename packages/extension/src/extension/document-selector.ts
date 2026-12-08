/**
 * The documents the language server is given: jPipe files on disk, and jPipe editors that are not
 * saved yet.
 *
 * An Untitled editor set to jPipe, which is how a model is often started, used to get nothing at
 * all, no completion, no diagnostics, no quick fix, until it was saved as a `.jd` file. That is the
 * moment a skeleton or a fix is most wanted. The server knows such a document has no folder, and
 * resolves no relative `load` in it until it is saved (`folderOf` in the language package); the
 * compiler is never run on one, since there is no file to give it.
 *
 * vscode-free, so `test/document-selector.test.ts` can hold it.
 */
export const JPIPE_DOCUMENT_SELECTOR = [
    { scheme: 'file', language: 'jpipe' },
    { scheme: 'untitled', language: 'jpipe' }
];

/**
 * Why a document cannot be previewed, exported or run, or `undefined` when it can: the compiler
 * and the runner read files, and a jPipe editor that was never saved is none. Its path would be
 * `/Untitled-1`, which they would be asked to read and fail on.
 */
export function unsavedReason(uri: { readonly scheme: string }): string | undefined {
    return uri.scheme === 'file'
        ? undefined
        : 'Save this editor as a .jd file first: the jPipe compiler and jpipe-runner read files, not editors.';
}
