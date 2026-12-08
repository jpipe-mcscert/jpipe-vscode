/**
 * One describe per action, plus a first block for the dispatcher itself.
 *
 * The dispatcher cases are worth their own coverage because they encode promises every action
 * relies on and no single action can test: that one module throwing does not take the others down
 * with it, that a fix is offered only against its own diagnostic, and that the same action reached
 * twice appears once.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { CodeActionKind } from 'vscode-languageserver';
import { JpipeIssue, ORGANIZE_LOADS_KIND, issueCodeOf } from 'jpipe-language';
import { CURSOR, actionTitles, applyCodeAction, expectFixResolves, listCodeActions, listWithRegistry, parseValidated } from './code-action-helper.js';

/**
 * The titles offered by one action, in order.
 *
 * A fixture that exercises one rule usually trips others in passing — an override written with
 * the wrong keyword is also, incidentally, a strategy nothing supports. Asserting on the whole
 * menu would make every test a test of every action, so each names the repair it is about.
 */
async function titlesMatching(input: string, pattern: RegExp): Promise<string[]> {
    return (await actionTitles(input)).filter(title => pattern.test(title));
}

/** A template with two abstract supports, used wherever an override is under test. */
const TEMPLATE = `template T {
    @support a is "An abstract support"
    @support b is "Another abstract support"
    conclusion c is "A claim"
    strategy s is "A strategy"
    a supports s
    b supports s
    s supports c
}`;

describe('the code action dispatcher', () => {

    test('offers no quick fix on a model with no problems', async () => {
        expect(await actionTitles(`justification J {
    conclusion c is "A claim"
    strategy s is "A strategy"
    evidence e is "Some evidence"
    e supports s
    s supports c
}`, CodeActionKind.QuickFix)).toEqual([]);
    });

    test('marks a quick fix as such, and links it to the diagnostic it repairs', async () => {
        const [action] = await listCodeActions(
            `${TEMPLATE}\njustification J implements T { strategy T:a is "A" evidence T:b is "B" }`
        );
        expect(action.kind).toBe(CodeActionKind.QuickFix);
        expect(action.diagnostics).toHaveLength(1);
        expect(action.diagnostics![0].data).toMatchObject({ code: JpipeIssue.SupportOverrideType });
    });

    // The whole point of one-module-per-action is that they fail separately. If a module that
    // throws could blank the menu, a single edge case in one fix would silently disable the rest.
    test('a module that throws does not take the others down with it', async () => {
        const actions = await listWithRegistry(
            `${TEMPLATE}\njustification J implements T { strategy T:a is "A" evidence T:b is "B" }`,
            {
                quickFixes: [
                    {
                        id: 'explodes',
                        codes: [JpipeIssue.SupportOverrideType],
                        create() { throw new Error('boom'); }
                    },
                    {
                        id: 'survives',
                        codes: [JpipeIssue.SupportOverrideType],
                        create: () => [{ title: 'Still offered' }]
                    }
                ],
                refactorings: []
            }
        );
        expect(actions.map(a => a.title)).toEqual(['Still offered']);
    });

    // The same problem can be reported once per detail, so a fix-all is reached more than once.
    test('an identical action reached twice is offered once', async () => {
        const actions = await listWithRegistry(
            'justification A { conclusion c is "C" }\njustification B is assemble(A)',
            {
                quickFixes: [{
                    id: 'fix-all',
                    codes: [JpipeIssue.MissingConfigKey],
                    create: () => [{ title: 'Add all required keys' }]
                }],
                refactorings: []
            }
        );
        expect(actions.map(a => a.title)).toEqual(['Add all required keys']);
    });

    // A request filtered to source actions must not be answered with quick fixes.
    test('respects the kinds the client asked for', async () => {
        const source = `${TEMPLATE}\njustification J implements T { strategy T:a is "A" evidence T:b is "B" }`;
        expect(await actionTitles(source)).not.toEqual([]);
        expect(await actionTitles(source, ORGANIZE_LOADS_KIND)).toEqual([]);
    });
});

describe('fix-override-type', () => {

    const wrongType = (keyword: string) =>
        `${TEMPLATE}\njustification J implements T { ${keyword} T:a is "A" evidence T:b is "B" }`;

    test('offers one action per keyword that may refine an @support', async () => {
        expect(await titlesMatching(wrongType('strategy'), /^Change '/)).toEqual([
            "Change 'strategy' to 'evidence'",
            "Change 'strategy' to 'sub-conclusion'"
        ]);
    });

    test('replaces only the keyword, leaving the id and the label alone', async () => {
        const after = await applyCodeAction(wrongType('strategy'), { title: "Change 'strategy' to 'evidence'" });
        expect(after).toContain('evidence T:a is "A"');
        expect(after).not.toContain('strategy T:a');
    });

    test('resolves the diagnostic it claims to', async () => {
        await expectFixResolves(
            wrongType('strategy'),
            { title: "Change 'strategy' to 'evidence'" },
            JpipeIssue.SupportOverrideType
        );
    });

    test('converting to a sub-conclusion resolves it too', async () => {
        const after = await expectFixResolves(
            wrongType('strategy'),
            { title: "Change 'strategy' to 'sub-conclusion'" },
            JpipeIssue.SupportOverrideType
        );
        expect(after).toContain('sub-conclusion T:a is "A"');
    });

    // ⌘. then Enter should pick the keyword that needs nothing else added to be valid.
    test('prefers evidence', async () => {
        const [preferred] = await listCodeActions(wrongType('strategy'));
        expect(preferred.title).toBe("Change 'strategy' to 'evidence'");
        expect(preferred.isPreferred).toBe(true);
    });

    test('a conclusion used as an override is offered the same repair', async () => {
        expect(await titlesMatching(wrongType('conclusion'), /^Change '/)).toEqual([
            "Change 'conclusion' to 'evidence'",
            "Change 'conclusion' to 'sub-conclusion'"
        ]);
    });

    test('is not offered where the override is already well typed', async () => {
        expect(await titlesMatching(
            `${TEMPLATE}\njustification J implements T { evidence T:a is "A" sub-conclusion T:b is "B" }`,
            /^Change '/
        )).toEqual([]);
    });
});

describe('add-support-override', () => {

    const missing = (body: string) => `${TEMPLATE}\njustification J implements T {\n${body}\n}`;
    const SKELETON = '    conclusion own is "Own claim"\n    strategy st is "Own strategy"\n    st supports own';

    /** A template with `n` abstract supports, none of them overridden. */
    const withGaps = (n: number) => `template t {
    conclusion c is "C"
    strategy s is "S"
${Array.from({ length: n }, (_, i) => `    @support abs${i + 1} is "Abstract #${i + 1}"`).join('\n')}
    s supports c
${Array.from({ length: n }, (_, i) => `    abs${i + 1} supports s`).join('\n')}
}
justification ${CURSOR}j implements t {
    conclusion own is "Own"
    strategy st is "St"
    evidence ev is "Ev"
    ev supports st
    st supports own
}`;

    // It was offered, but between the first override's options and the second's, where it reads
    // as absent to anyone scanning the top of the menu. A justification just pointed at a
    // template is missing all of them, and closing them one at a time is not the intent.
    test('the fix-all leads the menu when several are missing', async () => {
        const titles = await actionTitles(withGaps(3), CodeActionKind.QuickFix);
        expect(titles[0]).toBe('Override all 3 missing @support elements');
    });

    test('there is no fix-all when only one is missing', async () => {
        const titles = await actionTitles(withGaps(1), CodeActionKind.QuickFix);
        expect(titles.some(t => t.startsWith('Override all'))).toBe(false);
    });

    // At most one action may lead, and with several gaps it should not be a single override.
    test('exactly one action is preferred, and it is the fix-all', async () => {
        const actions = await listCodeActions(withGaps(3), CodeActionKind.QuickFix);
        const preferred = actions.filter(a => a.isPreferred);
        expect(preferred.map(a => a.title)).toEqual(['Override all 3 missing @support elements']);
    });

    test('with one gap the evidence variant leads instead', async () => {
        const actions = await listCodeActions(withGaps(1), CodeActionKind.QuickFix);
        const preferred = actions.filter(a => a.isPreferred);
        expect(preferred.map(a => a.title)).toEqual(["Override '@support abs1' with evidence"]);
    });

    test('the fix-all closes every gap in one edit', async () => {
        const after = await expectFixResolves(
            withGaps(3),
            { title: 'Override all 3 missing @support elements' },
            JpipeIssue.NoAbstractSupport
        );
        for (const id of ['t:abs1', 't:abs2', 't:abs3']) {
            expect(after).toContain(`evidence ${id} is `);
        }
    });

    // `{ }` does not parse — a body needs at least one member — so a justification just pointed
    // at a template sits in exactly that state, with the override it is missing being the very
    // thing that would make it parse again. The insertion logic used to give up on a model with
    // no body, withholding the fix at the one moment it is most wanted.
    describe('a justification whose body is still empty', () => {

        const EMPTY = (body: string) => `template t {
    conclusion c is "A conclusion"
    strategy s is "A strategy"
    @support abs is "Abstract"
    s supports c
    abs supports s
}
justification ${CURSOR}no_namespace implements t {${body}}`;

        const SHAPES: ReadonlyArray<readonly [string, string]> = [
            ['nothing at all', '\n'],
            ['only a comment', '\n    //evidence abs is "Evidence"\n'],
            ['braces on one line', ' ']
        ];

        test.each(SHAPES)('is offered the override when it holds %s', async (_label, body) => {
            const titles = await actionTitles(EMPTY(body), CodeActionKind.QuickFix);
            expect(titles).toContain("Override '@support abs' with evidence");
        });

        test.each(SHAPES)('applying it leaves a file that parses, from %s', async (_label, body) => {
            const after = await applyCodeAction(EMPTY(body), { title: "Override '@support abs' with evidence" });
            const reparsed = await parseValidated(after);
            expect(reparsed.parseResult.parserErrors.map(e => e.message)).toEqual([]);
            expect(after).toContain('evidence t:abs is "Abstract"');
        });

        // A comment sitting where the declarations go is the author's note about what belongs
        // there; the fix writes above it rather than over it.
        test('a comment in the body is kept', async () => {
            const after = await applyCodeAction(
                EMPTY('\n    //evidence abs is "Evidence"\n'),
                { title: "Override '@support abs' with evidence" }
            );
            expect(after).toContain('//evidence abs is "Evidence"');
        });

        test('the declaration is indented inside the braces', async () => {
            const after = await applyCodeAction(EMPTY('\n'), { title: "Override '@support abs' with evidence" });
            expect(after).toContain('{\n    evidence t:abs is "Abstract"\n}');
        });
    });

    test('offers both keywords that may refine an @support, plus a fix-all', async () => {
        expect(await titlesMatching(missing(SKELETON), /^Override /)).toEqual([
            'Override all 2 missing @support elements',
            "Override '@support a' with evidence",
            "Override '@support a' with sub-conclusion",
            "Override '@support b' with evidence",
            "Override '@support b' with sub-conclusion"
        ]);
    });

    test('writes the qualified id the template demands and reuses its label', async () => {
        const after = await applyCodeAction(missing(SKELETON), { title: "Override '@support a' with evidence" });
        expect(after).toContain('evidence T:a is "An abstract support"');
    });

    test('inserts among the declarations, above the relations', async () => {
        const after = await applyCodeAction(missing(SKELETON), { title: "Override '@support a' with evidence" });
        const lines = after.split('\n').map(l => l.trim());
        expect(lines.indexOf('evidence T:a is "An abstract support"'))
            .toBeLessThan(lines.indexOf('st supports own'));
    });

    test('matches the indentation of the declarations it joins', async () => {
        const after = await applyCodeAction(missing(SKELETON), { title: "Override '@support a' with evidence" });
        expect(after).toContain('\n    evidence T:a is');
    });

    test('the fix-all closes every gap at once and resolves the diagnostic', async () => {
        const after = await expectFixResolves(
            missing(SKELETON),
            { title: 'Override all 2 missing @support elements' },
            JpipeIssue.NoAbstractSupport
        );
        expect(after).toContain('evidence T:a is "An abstract support"');
        expect(after).toContain('evidence T:b is "Another abstract support"');
    });

    test('an override already written is not offered again, and not counted', async () => {
        const titles = await titlesMatching(missing(`    evidence T:a is "An abstract support"\n${SKELETON}`), /^Override /);
        expect(titles).toContain("Override '@support b' with evidence");
        expect(titles).not.toContain("Override '@support a' with evidence");
        // One gap left, so no fix-all.
        expect(titles.some(t => t.startsWith('Override all'))).toBe(false);
    });
});

describe('fix-operator-name', () => {

    const composed = (operator: string) =>
        `justification A {\n    conclusion c is "C"\n}\njustification B is ${operator}(A) { conclusionLabel: "C" strategyLabel: "S" }`;

    test('offers the known operators, nearest spelling first', async () => {
        expect(await titlesMatching(composed('assmble'), /^Change to /)).toEqual([
            "Change to 'assemble'",
            "Change to 'refine'"
        ]);
    });

    test('ranks by edit distance rather than declaration order', async () => {
        expect((await titlesMatching(composed('refin'), /^Change to /))[0]).toBe("Change to 'refine'");
    });

    test('replaces the operator and resolves the diagnostic', async () => {
        const after = await expectFixResolves(
            composed('assmble'),
            { title: "Change to 'assemble'" },
            JpipeIssue.UnknownOperator
        );
        expect(after).toContain('is assemble(A)');
    });

    test('is not offered for a valid operator', async () => {
        expect(await titlesMatching(composed('assemble'), /^Change to /)).toEqual([]);
    });
});

describe('add-required-config-keys', () => {

    test('adds a single missing key inside the existing block', async () => {
        const after = await expectFixResolves(
            'justification A {\n    conclusion c is "C"\n}\njustification B is assemble(A) { conclusionLabel: "C" }',
            { title: "Add required key 'strategyLabel'" },
            JpipeIssue.MissingConfigKey
        );
        expect(after).toContain('{ conclusionLabel: "C" strategyLabel: "" }');
    });

    // `RuleConfig` is `'{' entries+=KeyValDecl+ '}'`, so writing an empty `{}` would not parse.
    // `expectFixResolves` re-parses, which is what makes this case meaningful.
    test('creates the block and its entries together when there is none', async () => {
        const after = await expectFixResolves(
            'justification A {\n    conclusion c is "C"\n}\njustification B is assemble(A)',
            { title: 'Add all 2 required keys' },
            JpipeIssue.MissingConfigKey
        );
        // Laid out the way every config block in the language's own examples is written.
        expect(after).toContain('justification B is assemble(A) {\n    conclusionLabel: ""\n    strategyLabel: ""\n}');
    });

    test('a created block follows the indentation of the model it belongs to', async () => {
        const after = await expectFixResolves(
            'justification A {\n    conclusion c is "C"\n}\n    justification B is refine(A, A)',
            { title: "Add required key 'hook'" },
            JpipeIssue.MissingConfigKey
        );
        expect(after).toContain('    justification B is refine(A, A) {\n        hook: ""\n    }');
    });

    test('offers a fix-all only when more than one key is missing', async () => {
        const one = await actionTitles('justification A {\n    conclusion c is "C"\n}\njustification B is assemble(A) { conclusionLabel: "C" }');
        expect(one.some(t => t.startsWith('Add all'))).toBe(false);
    });

    test('adds a line to a block already spread over lines', async () => {
        const after = await expectFixResolves(
            'justification A {\n    conclusion c is "C"\n}\njustification B is assemble(A) {\n    conclusionLabel: "C"\n}',
            { title: "Add required key 'strategyLabel'" },
            JpipeIssue.MissingConfigKey
        );
        expect(after).toContain('\n    conclusionLabel: "C"\n    strategyLabel: ""\n');
    });
});

describe('fix-config-key', () => {

    const withKey = (key: string) =>
        `justification A {\n    conclusion c is "C"\n}\njustification B is assemble(A) { conclusionLabel: "C" strategyLabel: "S" ${key}: "X" }`;

    test('suggests the near-matching key and offers removal', async () => {
        expect(await titlesMatching(withKey('unifyBu'), /^(Change to|Remove config key) /)).toEqual([
            "Change to 'unifyBy'",
            "Remove config key 'unifyBu'"
        ]);
    });

    test('renaming resolves the diagnostic', async () => {
        const after = await expectFixResolves(
            withKey('unifyBu'),
            { title: "Change to 'unifyBy'" },
            JpipeIssue.UnknownConfigKey
        );
        expect(after).toContain('unifyBy: "X"');
    });

    test('removal takes the entry without disturbing its siblings on the same line', async () => {
        const after = await expectFixResolves(
            withKey('nonsense'),
            { title: "Remove config key 'nonsense'" },
            JpipeIssue.UnknownConfigKey
        );
        expect(after).toContain('{ conclusionLabel: "C" strategyLabel: "S" }');
    });

    test('offers no rename onto a key the block already sets', async () => {
        const titles = await actionTitles(
            `justification A {\n    conclusion c is "C"\n}\njustification B is assemble(A) { conclusionLabel: "C" strategyLabel: "S" conclusionLabe: "X" }`
        );
        expect(titles).not.toContain("Change to 'conclusionLabel'");
    });

    test('a key nothing resembles is only offered removal', async () => {
        expect(await titlesMatching(withKey('zzzzzzzzzzzz'), /^(Change to|Remove config key) /))
            .toEqual(["Remove config key 'zzzzzzzzzzzz'"]);
    });
});

describe('remove-load', () => {

    const unresolvable = 'load "nowhere.jd"\njustification J {\n    conclusion c is "C"\n    strategy s is "S"\n    s supports c\n}';

    test('offers to remove a load that resolves to nothing', async () => {
        expect(await actionTitles(unresolvable)).toContain("Remove load 'nowhere.jd'");
    });

    test('removal takes the whole line, leaving the rest of the file alone', async () => {
        const after = await expectFixResolves(
            unresolvable,
            { title: "Remove load 'nowhere.jd'" },
            JpipeIssue.LoadUnresolved
        );
        expect(after).toBe('justification J {\n    conclusion c is "C"\n    strategy s is "S"\n    s supports c\n}');
    });

    test('removes only the offending load when several are present', async () => {
        const after = await applyCodeAction(
            'load "nowhere.jd"\nload "elsewhere.jd"\njustification J {\n    conclusion c is "C"\n}',
            { title: "Remove load 'nowhere.jd'" }
        );
        expect(after).toContain('load "elsewhere.jd"');
        expect(after).not.toContain('nowhere.jd');
    });

    test('is not offered for a load that resolves', async () => {
        expect(await titlesMatching(
            'justification J {\n    conclusion c is "C"\n    strategy s is "S"\n    s supports c\n}',
            /^Remove load /
        )).toEqual([]);
    });
});

describe('add-supporter', () => {

    const lonelyConclusion = 'justification J {\n    conclusion c is "A claim"\n}';
    const lonelyStrategy = 'justification J {\n    conclusion c is "A claim"\n    strategy s is "A strategy"\n    s supports c\n}';

    test('a conclusion may only be offered a strategy', async () => {
        expect(await actionTitles(lonelyConclusion, CodeActionKind.QuickFix))
            .toEqual(["Add a strategy supporting 'c'"]);
    });

    test('a strategy is offered evidence or a sub-conclusion', async () => {
        expect(await actionTitles(lonelyStrategy, CodeActionKind.QuickFix)).toEqual([
            "Add some evidence supporting 's'",
            "Add a sub-conclusion supporting 's'"
        ]);
    });

    test('writes both the declaration and the relation, and resolves the diagnostic', async () => {
        const after = await expectFixResolves(
            lonelyConclusion,
            { title: "Add a strategy supporting 'c'" },
            JpipeIssue.ConclusionSupported
        );
        expect(after).toContain('strategy s is ""');
        expect(after).toContain('s supports c');
    });

    // `conclusion-supported` covers both "no support at all" and "support, but none of it from a
    // strategy" — one compiler rule, one code (jpipe-vscode ADR-VSC-0022). The fix branches on the
    // AST node rather than the code, so it has to reach the second branch as well as the first.
    test('is still offered when the conclusion has support, but none from a strategy', async () => {
        const after = await expectFixResolves(
            'justification J {\n    conclusion c is "A claim"\n    evidence e is "Some evidence"\n    e supports c\n}',
            { title: "Add a strategy supporting 'c'" },
            JpipeIssue.ConclusionSupported
        );
        expect(after).toContain('strategy s is ""');
        expect(after).toContain('s supports c');
    });

    test('puts the relation below the relations already there', async () => {
        const after = await expectFixResolves(
            lonelyStrategy,
            { title: "Add some evidence supporting 's'" },
            JpipeIssue.StrategySupported
        );
        const lines = after.split('\n').map(l => l.trim());
        expect(lines.indexOf('evidence e is ""')).toBeLessThan(lines.indexOf('s supports c'));
        expect(lines.indexOf('s supports c')).toBeLessThan(lines.indexOf('e supports s'));
    });

    test('picks an id that is not already taken', async () => {
        const after = await applyCodeAction(
            'justification J {\n    conclusion c is "A claim"\n    strategy s is "Taken"\n    evidence e is "E"\n    e supports s\n    s supports c\n}\njustification K {\n    conclusion c2 is "Another"\n}',
            { title: "Add a strategy supporting 'c2'" }
        );
        // `s` belongs to the other model, so the fresh id here may still be `s`.
        expect(after).toContain('strategy s is ""');
        expect(after).toContain('s supports c2');
    });

    test('avoids colliding with an id in the same model', async () => {
        const after = await applyCodeAction(
            'justification J {\n    conclusion c is "A claim"\n    strategy s is "Unrelated"\n    evidence e is "E"\n    e supports s\n}',
            { title: "Add a strategy supporting 'c'" }
        );
        expect(after).toContain('strategy s1 is ""');
        expect(after).toContain('s1 supports c');
    });

    test('is not offered to an element that is already supported', async () => {
        expect(await actionTitles(
            'justification J {\n    conclusion c is "C"\n    strategy s is "S"\n    evidence e is "E"\n    e supports s\n    s supports c\n}',
            CodeActionKind.QuickFix
        )).toEqual([]);
    });
});

describe('remove-load on a broken pattern', () => {

    // A pattern that does not compile cannot have a file suggested for it, so without this the
    // lightbulb offers nothing at all on the one load the user most clearly has to deal with.
    test('offers removal for a malformed glob', async () => {
        const titles = await actionTitles(
            'load "models/[.jd"\njustification J {\n    conclusion c is "C"\n    strategy s is "S"\n    s supports c\n}',
            CodeActionKind.QuickFix
        );
        expect(titles).toContain("Remove load 'models/[.jd'");
    });

    test('removal leaves a parseable file', async () => {
        const after = await applyCodeAction(
            'load "models/[.jd"\njustification J {\n    conclusion c is "C"\n}',
            { title: "Remove load 'models/[.jd'" }
        );
        expect(after).toBe('justification J {\n    conclusion c is "C"\n}');
    });
});

describe('reaching a fix from the line it belongs to', () => {

    // Diagnostics in this language are anchored on an identifier, so the squiggle under
    // `Justification 'j' must override …` is the single character `j`. A client sends only the
    // diagnostics overlapping the caret, so relying on its set alone put the lightbulb on one
    // character of one line and nowhere else — not how quick fixes behave anywhere else.
    const MISSING_OVERRIDE = `${TEMPLATE}
justification J implements T {
    conclusion own is "Own claim"
    strategy st is "Own strategy"
    evidence ev is "Own evidence"
    ev supports st
    st supports own
}`;

    test('the diagnostic itself stays narrow', async () => {
        const document = await parseValidated(MISSING_OVERRIDE);
        const anchored = (document.diagnostics ?? [])
            .filter(d => issueCodeOf(d) === JpipeIssue.NoAbstractSupport);
        expect(anchored.length).toBeGreaterThan(0);
        // One identifier wide — precise, which is what a squiggle should be.
        const [first] = anchored;
        expect(first.range.end.character - first.range.start.character).toBeLessThanOrEqual(2);
    });

    test.each([
        ['at the start of the line', 0],
        ['in the middle of the keyword', 6],
        ['at the end of the line', 28]
    ])('the fix is offered %s', async (_label, column) => {
        // Place the cursor on the header line, away from the identifier itself.
        const lines = MISSING_OVERRIDE.split('\n');
        const headerLine = lines.findIndex(l => l.startsWith('justification J'));
        const before = lines.slice(0, headerLine).join('\n');
        const header = lines[headerLine];
        const at = Math.min(column, header.length);
        const marked = [
            before,
            header.slice(0, at) + CURSOR + header.slice(at),
            ...lines.slice(headerLine + 1)
        ].join('\n');

        const titles = await actionTitles(marked, CodeActionKind.QuickFix);
        expect(titles.some(t => t.startsWith("Override '@support"))).toBe(true);
    });

    // A missing override is a fact about the whole justification, and `Convert to template` is
    // already offered throughout it. Having the fix and the refactoring disagree about where they
    // apply was the confusing part.
    test('a model-level fix reaches the whole model, like the refactorings do', async () => {
        const lines = MISSING_OVERRIDE.split('\n');
        const start = lines.findIndex(l => l.startsWith('justification J'));

        for (let line = start; line < lines.length; line++) {
            const marked = [
                ...lines.slice(0, line),
                CURSOR + lines[line],
                ...lines.slice(line + 1)
            ].join('\n');
            const titles = await actionTitles(marked, CodeActionKind.QuickFix);
            expect(
                titles.some(t => t.startsWith("Override '@support")),
                `no override fix offered on "${lines[line].trim()}"`
            ).toBe(true);
        }
    });

    // The other half of the rule: a fix about one declaration must not follow you around the
    // model, or every line inside a justification ends up carrying every other line's repairs.
    test('a declaration-level fix stays on its declaration', async () => {
        const lines = [
            'template T {',
            '    @support abs is "Abstract"',
            '    conclusion c is "C"',
            '    strategy s is "S"',
            '    abs supports s',
            '    s supports c',
            '}',
            'justification J implements T {',
            '    strategy T:abs is "Wrong keyword"',
            '    conclusion own is "Own"',
            '    strategy st is "St"',
            '    evidence ev is "Ev"',
            '    ev supports st',
            '    st supports own',
            '}'
        ];
        const declaration = lines.findIndex(l => l.includes('strategy T:abs'));

        for (let line = 0; line < lines.length; line++) {
            const marked = [
                ...lines.slice(0, line),
                CURSOR + lines[line],
                ...lines.slice(line + 1)
            ].join('\n');
            const titles = await actionTitles(marked, CodeActionKind.QuickFix);
            const offered = titles.some(t => t.startsWith("Change 'strategy' to"));
            expect(offered, `line ${line}: "${lines[line].trim()}"`).toBe(line === declaration);
        }
    });
});

describe('fix-inherited-conclusion', () => {

    const BASE = 'template B { conclusion c is "C"  strategy s is "S"  @support e is "E"  s supports c  e supports s }';
    const ownConclusion = `${BASE}\njustification J implements B {\n    evidence B:e is "E1"\n    conclusion x is "X"\n    strategy y is "Y"\n    B:e supports y\n    y supports x\n}`;

    test('offers to turn the conclusion into a sub-conclusion', async () => {
        expect(await titlesMatching(ownConclusion, /^Change 'conclusion'/))
            .toEqual(["Change 'conclusion' to 'sub-conclusion'"]);
    });

    test('replaces only the keyword, so the relations using it still resolve', async () => {
        const after = await expectFixResolves(
            ownConclusion,
            { title: "Change 'conclusion' to 'sub-conclusion'" },
            JpipeIssue.InheritedConclusion
        );
        expect(after).toContain('sub-conclusion x is "X"');
        expect(after).toContain('y supports x');
        const reparsed = await parseValidated(after);
        expect((reparsed.diagnostics ?? []).map(d => issueCodeOf(d))).toEqual([]);
    });

    test('is preferred', async () => {
        const [action] = (await listCodeActions(ownConclusion))
            .filter(candidate => candidate.title === "Change 'conclusion' to 'sub-conclusion'");
        expect(action.isPreferred).toBe(true);
    });

    // A conclusion spelled as an override is discarded, so the `@support` is reported missing
    // rather than overridden by the wrong kind. Either keyword that may refine an `@support` makes
    // it a valid override, so one fix clears both problems.
    test.each(['evidence', 'sub-conclusion'])('turns a conclusion spelled as an override into %s', async keyword => {
        const source = `${BASE}\njustification J implements B { conclusion B:e is "E" }`;
        expect(await titlesMatching(source, /^Change 'conclusion'/)).toEqual([
            "Change 'conclusion' to 'evidence'",
            "Change 'conclusion' to 'sub-conclusion'"
        ]);
        const after = await applyCodeAction(source, { title: `Change 'conclusion' to '${keyword}'` });
        expect(after).toContain(`${keyword} B:e is "E"`);
        const reparsed = await parseValidated(after);
        expect((reparsed.diagnostics ?? []).map(d => issueCodeOf(d))).toEqual([]);
    });

    // `B:c` is the template's own conclusion, not a `@support`: an evidence or a sub-conclusion
    // under that id is refused too, so any keyword would trade this error for another.
    test.each(['B:c', 'X:e'])('offers nothing for %s, which names no @support', async id => {
        const source = `${BASE}\njustification J implements B { evidence B:e is "E1"  conclusion ${id} is "C" }`;
        expect(await titlesMatching(source, /^Change 'conclusion'/)).toEqual([]);
    });

    test('is not offered for a conclusion a model may declare', async () => {
        expect(await titlesMatching(BASE, /^Change 'conclusion'/)).toEqual([]);
    });

    // Above a composition no compiler has built, the elements inherited are only those the bodies
    // show. A suffix naming one of them may name hidden ones too, and the override would then be
    // ambiguous; a full id is exact whatever else is hidden.
    describe('below a composition the compiler has not built', () => {
        let dir: string;
        let lib: string;

        beforeAll(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jpipe-unbuilt-'));
            lib = path.join(dir, 'lib.jd').replaceAll('\\', '/');
            fs.writeFileSync(lib, [
                'justification P { conclusion c is "C"  strategy s is "S"  evidence e is "E"  e supports s  s supports c }',
                'justification Q { conclusion r is "R"  strategy t is "T"  evidence f is "F"  f supports t  t supports r }',
                'template K is refine(P, Q) { hook: "e" }',
                'template U implements K { @support a is "A" }'
            ].join('\n'));
        });

        afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

        const below = (id: string) => `load "${lib}" as lib\njustification J implements lib:U { conclusion ${id} is "A" }`;

        test('offers no keyword for a suffix, which may name hidden elements too', async () => {
            expect(await titlesMatching(below('U:a'), /^Change 'conclusion'/)).toEqual([]);
        });

        test('offers the repair for the full id, which names one element whatever is hidden', async () => {
            expect(await titlesMatching(below('lib:U:a'), /^Change 'conclusion'/)).toEqual([
                "Change 'conclusion' to 'evidence'",
                "Change 'conclusion' to 'sub-conclusion'"
            ]);
        });
    });
});

describe('fix-unification-method', () => {

    const composed = (unifyBy: string) =>
        `justification A { conclusion c is "C" }\njustification B { conclusion c is "C" }\njustification ${CURSOR}Composed is refine(A, B) { hook: "c" unifyBy: "${unifyBy}" }`;

    test('offers the names this workspace knows', async () => {
        expect(await actionTitles(composed('samelabel'), CodeActionKind.QuickFix))
            .toContain("Change to 'sameLabel'");
    });

    test('replaces the value inside its quotes', async () => {
        const after = await expectFixResolves(
            composed('samelabel'),
            { title: "Change to 'sameLabel'" },
            JpipeIssue.UnknownUnificationMethod
        );
        expect(after).toContain('unifyBy: "sameLabel"');
    });

    // Dropping the key silently changes which elements get unified, which is a decision the
    // author makes rather than a repair the editor offers.
    test('does not offer to remove the key', async () => {
        const titles = await actionTitles(composed('nonexistent'), CodeActionKind.QuickFix);
        expect(titles.some(t => t.toLowerCase().includes('remove'))).toBe(false);
    });
});

/** The minimal argument, as the fixes write it: laid out as the formatter would, labels empty. */
const MINIMAL_BODY = [
    '    evidence   e is ""',
    '    strategy   s is ""',
    '    conclusion c is ""',
    '    e supports s',
    '    s supports c'
];

describe('add-model', () => {

    test('starts an empty file with a justification that builds', async () => {
        const after = await expectFixResolves('', { title: /^Add justification '\w+'$/ }, JpipeIssue.NoEmptyUnit);
        expect(after).toMatch(/^justification \w+ \{\n/);
        expect(after.split('\n').slice(1)).toEqual([...MINIMAL_BODY, '}', '']);
        await expectNoErrors(after);
    });

    test('or with a template, an @support where the evidence would be', async () => {
        const after = await expectFixResolves('', { title: /^Add template '\w+'$/ }, JpipeIssue.NoEmptyUnit);
        expect(after).toMatch(/^template \w+ \{\n    @support   e is ""\n/);
        await expectNoErrors(after);
    });

    test('offers the justification first', async () => {
        const offered = await listCodeActions('');
        expect(offered.map(action => action.title)).toEqual([
            expect.stringMatching(/^Add justification /),
            expect.stringMatching(/^Add template /)
        ]);
        expect(offered[0].isPreferred).toBe(true);
    });

    test('replaces a file of blanks outright', async () => {
        const after = await expectFixResolves('\n\n   \n', { title: /^Add justification/ }, JpipeIssue.NoEmptyUnit);
        expect(after).toMatch(/^justification /);
    });

    // A file of comments is fixed from any of its lines, not only the first, where the
    // diagnostic is anchored: the problem is the whole file.
    test('keeps the comments of a file, and is reached from any line of it', async () => {
        const after = await expectFixResolves(
            `// The release argument\n/* written by the QA team */\n\n${CURSOR}`,
            { title: /^Add justification/ },
            JpipeIssue.NoEmptyUnit
        );
        expect(after).toMatch(/^\/\/ The release argument\n\/\* written by the QA team \*\/\n\njustification \w+ \{\n/);
    });

    // `no-empty-unit` is also reported for a file whose text does not parse at all; a model
    // added after a misspelt keyword would not parse either.
    test('is not offered for a file holding text that does not parse', async () => {
        expect(await titlesMatching('justificaton J {\n    conclusion c is "C"\n}', /^Add (justification|template)/)).toEqual([]);
    });
});

describe('add-conclusion', () => {

    test('fills an empty justification with a minimal argument', async () => {
        const after = await expectFixResolves(
            'justification J {\n}',
            { title: "Fill 'J' with a minimal argument" },
            JpipeIssue.ConclusionPresent
        );
        expect(after).toBe(['justification J {', ...MINIMAL_BODY, '}'].join('\n'));
        await expectNoErrors(after);
    });

    test('fills an empty template with an @support where the evidence would be', async () => {
        const after = await expectFixResolves(
            'template T { }',
            { title: "Fill 'T' with a minimal argument" },
            JpipeIssue.ConclusionPresent
        );
        expect(after).toContain('\n    @support   e is ""\n');
        await expectNoErrors(after);
    });

    test('writes into the body, not into a comment of the header holding a brace', async () => {
        const after = await expectFixResolves(
            'justification J /* { */ {\n}',
            { title: "Fill 'J' with a minimal argument" },
            JpipeIssue.ConclusionPresent
        );
        expect(after).toBe(['justification J /* { */ {', ...MINIMAL_BODY, '}'].join('\n'));
    });

    test('keeps a comment left in the empty body', async () => {
        const after = await expectFixResolves(
            'justification J {\n    // to do\n}',
            { title: "Fill 'J' with a minimal argument" },
            JpipeIssue.ConclusionPresent
        );
        expect(after).toContain('    s supports c\n    // to do\n}');
    });

    test('is offered from inside the empty body, and prefers the minimal argument', async () => {
        const offered = (await listCodeActions(`justification J {\n    ${CURSOR}\n}`))
            .filter(action => action.kind === CodeActionKind.QuickFix);
        expect(offered.map(action => action.title)).toEqual([
            "Fill 'J' with a minimal argument",
            "Add a conclusion to 'J'"
        ]);
        expect(offered[0].isPreferred).toBe(true);
    });

    test('can add the conclusion alone to an empty body', async () => {
        const after = await expectFixResolves(
            'justification J {\n}',
            { title: "Add a conclusion to 'J'" },
            JpipeIssue.ConclusionPresent
        );
        expect(after).toBe('justification J {\n    conclusion c is ""\n}');
    });

    test('supports the conclusion with the one strategy that supports nothing yet', async () => {
        const after = await expectFixResolves(
            'justification J {\n    evidence e is "E"\n    strategy s is "S"\n    e supports s\n}',
            { title: "Add a conclusion to 'J', supported by 's'" },
            JpipeIssue.ConclusionPresent
        );
        expect(after).toBe('justification J {\n    evidence e is "E"\n    strategy s is "S"\n    conclusion c is ""\n    e supports s\n    s supports c\n}');
        await expectNoErrors(after);
    });

    test('adds the conclusion alone when no strategy, or several, could support it', async () => {
        const none = await expectFixResolves(
            'justification J {\n    evidence e is "E"\n}',
            { title: "Add a conclusion to 'J'" },
            JpipeIssue.ConclusionPresent
        );
        expect(none).not.toContain('supports c');

        const two = await expectFixResolves(
            'justification J {\n    evidence e is "E"\n    strategy s is "S"\n    strategy t is "T"\n    e supports s\n    e supports t\n}',
            { title: "Add a conclusion to 'J'" },
            JpipeIssue.ConclusionPresent
        );
        expect(two).not.toContain('supports c');
    });

    test('picks an id that is not already taken', async () => {
        const after = await applyCodeAction(
            'justification J {\n    evidence c is "E"\n}',
            { title: "Add a conclusion to 'J'" }
        );
        expect(after).toContain('conclusion c1 is ""');
    });

    // Its conclusion is the template's: one of its own would be discarded by the compiler. The
    // template is reported too, and that is where the fix is offered.
    test('is not offered to a model that implements a template', async () => {
        const input = 'template T {\n    @support a is "A"\n    strategy s is "S"\n    a supports s\n}\njustification J implements T {\n    evidence T:a is "A"\n}';
        const offered = await actionTitles(input, CodeActionKind.QuickFix);
        expect(offered).not.toContain("Add a conclusion to 'J'");
        expect(offered).toContain("Add a conclusion to 'T', supported by 's'");
    });
});

/** Asserts that `text` parses and that nothing in it is an error: a model that builds. */
async function expectNoErrors(text: string): Promise<void> {
    const document = await parseValidated(text);
    expect(document.parseResult.parserErrors.map(error => error.message), text).toEqual([]);
    expect((document.diagnostics ?? []).filter(d => d.severity === 1).map(d => d.message), text).toEqual([]);
}
