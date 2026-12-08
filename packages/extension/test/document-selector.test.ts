import { describe, expect, test } from 'vitest';
import { JPIPE_DOCUMENT_SELECTOR } from '../src/extension/document-selector.js';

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
