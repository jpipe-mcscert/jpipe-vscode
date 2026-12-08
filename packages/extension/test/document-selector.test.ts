import { describe, expect, test } from 'vitest';
import { JPIPE_DOCUMENT_SELECTOR, unsavedReason } from '../src/extension/document-selector.js';

/**
 * Which documents the language server is given. A jPipe editor not saved yet is where a model is
 * often started, and it used to get no completion, diagnostic or quick fix until it was saved.
 */
describe('the documents the language server reads', () => {

    test.each(['file', 'untitled'])('include jPipe documents of the %s scheme', scheme => {
        expect(JPIPE_DOCUMENT_SELECTOR).toContainEqual({ scheme, language: 'jpipe' });
    });

    test('are jPipe documents only', () => {
        expect(JPIPE_DOCUMENT_SELECTOR.every(selector => selector.language === 'jpipe')).toBe(true);
    });
});

describe('what a document must be to be previewed, exported or run', () => {

    test('a file is enough', () => {
        expect(unsavedReason({ scheme: 'file' })).toBeUndefined();
    });

    test('an editor never saved is asked to be saved first', () => {
        expect(unsavedReason({ scheme: 'untitled' })).toMatch(/^Save this editor as a \.jd file first/);
    });
});
