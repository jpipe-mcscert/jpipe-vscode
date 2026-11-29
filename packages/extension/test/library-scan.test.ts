import { describe, expect, test } from 'vitest';
import { decoded, scanFile, scanLibrary } from '../src/extension/runner/library-scan.js';

/**
 * Recognising a jpipe-runner step library from its text.
 *
 * Two failures matter: a library left out of the Libraries view, so it can never be selected for
 * a run, and a file listed that is not one — which a run would load for nothing. Both come from
 * the same place: a tokenizer that loses track of what is code and what is a string or comment.
 */

const steps = (text: string) => scanLibrary(text).map(s => [s.kind, s.ids, s.functionName]);

describe('a step library', () => {

    test('as the README writes one', () => {
        expect(steps(`
from pathlib import Path

from jpipe_runner import Fail, Outcome, Pass, evidence, strategy


@evidence("release:e1", observes={"report": "mock/junit.xml"}, produces=["tests_pass"])
def the_test_suite_passes(report: Path) -> Outcome:
    """[evidence] The test suite passes"""
    return Pass(tests_pass=True)


@strategy("release:s", consumes=["tests_pass"])
def all_release_gates_pass(tests_pass: bool) -> Outcome:
    return Pass()
`)).toEqual([
            ['evidence', ['release:e1'], 'the_test_suite_passes'],
            ['strategy', ['release:s'], 'all_release_gates_pass']
        ]);
    });

    test('with a decorator spread over several lines, and several ids', () => {
        expect(steps(`
from jpipe_runner import evidence

@evidence(
    "rigor:r17:e_metric",
    'rigor:r18:e',  # an alias from composition
    observes={"metrics": "reports/metrics.csv"},
    produces=["metrics_reported"],
)
def report_metrics(metrics):
    pass
`)).toEqual([['evidence', ['rigor:r17:e_metric', 'rigor:r18:e'], 'report_metrics']]);
    });

    test('with every kind, imported in parentheses', () => {
        expect(steps(`
from jpipe_runner import (
    conclusion,
    evidence,
    strategy,
    sub_conclusion,
)

@sub_conclusion("j:sc")
def a(): ...
@conclusion("j:c")
def b(): ...
`).map(s => s[0])).toEqual(['sub_conclusion', 'conclusion']);
    });

    test('with the decorators renamed on import', () => {
        expect(steps(`
from jpipe_runner import evidence as ev, strategy as st
@ev("j:e")
def e(): ...
@st("j:s")
def s(): ...
`).map(s => s[0])).toEqual(['evidence', 'strategy']);
    });

    test('through the module, with or without an alias', () => {
        expect(steps(`
import os, jpipe_runner
import jpipe_runner as jr

@jpipe_runner.evidence("j:e1")
def one(): ...

@jr.strategy("j:s")
async def two(): ...
`)).toEqual([['evidence', ['j:e1'], 'one'], ['strategy', ['j:s'], 'two']]);
    });

    test('through a submodule import, which binds the package name too', () => {
        expect(steps('import jpipe_runner.outcomes\n@jpipe_runner.evidence("j:e")\ndef e(): ...\n'))
            .toEqual([['evidence', ['j:e'], 'e']]);
    });

    test('with a star import', () => {
        expect(steps('from jpipe_runner import *\n@evidence("j:e")\ndef e(): ...\n')).toHaveLength(1);
    });

    test('with other decorators stacked around the step', () => {
        expect(steps(`
import functools
from jpipe_runner import evidence

@functools.lru_cache
@evidence("j:e")
@other_decorator(1, 2)
def e(): ...
`)).toEqual([['evidence', ['j:e'], 'e']]);
    });

    test('keeps ids that are adjacent literals, and skips ones computed at run time', () => {
        expect(steps(`
from jpipe_runner import evidence
MODEL = "j"
@evidence("j:" "e1", MODEL + ":e2", f"{MODEL}:e3", ID)
def e(): ...
`)).toEqual([['evidence', ['j:e1'], 'e']]);
    });

    test('a string literal with a backslash-escaped quote does not end early', () => {
        expect(steps(`from jpipe_runner import evidence
x = "a \\" @evidence('nope')"
@evidence("j:e")
def e(): ...
`)).toEqual([['evidence', ['j:e'], 'e']]);
    });

    test('on Windows line endings, and after a line continuation', () => {
        expect(steps('from jpipe_runner \\\r\n    import evidence\r\n@evidence("j:e")\r\ndef e(): ...\r\n'))
            .toEqual([['evidence', ['j:e'], 'e']]);
    });
});

describe('not a step library', () => {

    test('a file that never mentions jpipe_runner', () => {
        expect(scanLibrary('@evidence("j:e")\ndef e(): ...\n')).toEqual([]);
    });

    test('a file that imports the runner but declares no step', () => {
        expect(scanLibrary('from jpipe_runner import Pass, Fail\n\ndef helper():\n    return Pass()\n')).toEqual([]);
    });

    test('decorators that only appear in comments and strings', () => {
        expect(scanLibrary(`
from jpipe_runner import evidence
# @evidence("j:commented")
"""
Usage:
    @evidence("j:in_a_docstring")
    def f(): ...
"""
EXAMPLE = '@evidence("j:in_a_string")'
`)).toEqual([]);
    });

    test('a step decorator used without parentheses, which the runner rejects', () => {
        expect(scanLibrary('from jpipe_runner import evidence\n@evidence\ndef e(): ...\n')).toEqual([]);
    });

    test('a same-named decorator imported from somewhere else', () => {
        expect(scanLibrary('import jpipe_runner\nfrom mylib import evidence\n@evidence("j:e")\ndef e(): ...\n')).toEqual([]);
    });

    test('a submodule imported under its own name, which has no step decorators', () => {
        expect(scanLibrary('import jpipe_runner.outcomes as o\n@o.evidence("j:e")\ndef e(): ...\n')).toEqual([]);
    });

    test('an unterminated string does not swallow the rest of the file', () => {
        expect(steps('from jpipe_runner import evidence\nx = "oops\n@evidence("j:e")\ndef e(): ...\n'))
            .toEqual([['evidence', ['j:e'], 'e']]);
    });
});

describe('a library being written', () => {

    test('importing a step decorator is enough, before its first step', () => {
        expect(scanFile('from jpipe_runner import Fail, Outcome, Pass, evidence, strategy\n'))
            .toEqual({ isLibrary: true, steps: [] });
    });

    test('importing only outcomes is a helper, not a library', () => {
        expect(scanFile('from jpipe_runner import Pass, Fail\n').isLibrary).toBe(false);
    });

    test('importing the module without applying a decorator is a helper too', () => {
        expect(scanFile('import jpipe_runner\nprint(jpipe_runner.__version__)\n').isLibrary).toBe(false);
    });

    test('a decorator mentioned only in a comment does not make a library', () => {
        expect(scanFile('# from jpipe_runner import evidence\n').isLibrary).toBe(false);
    });
});

describe('what a step observes', () => {
    const observes = (decorator: string, imports = 'from jpipe_runner import Env, File, JsonValue, evidence') =>
        scanLibrary(`${imports}\n\n${decorator}\ndef step(**kw):\n    pass\n`)[0].observes;

    test('a path or a glob, written as a string or as File(...)', () => {
        expect(observes('@evidence("e", observes={"log": "build/tests.log", "reports": File("build/*.xml")})')).toEqual([
            { parameter: 'log', kind: 'file', path: 'build/tests.log' },
            { parameter: 'reports', kind: 'file', path: 'build/*.xml' }
        ]);
    });

    test('a value in a JSON file, with its pointer or without, given by position or by name', () => {
        expect(observes('@evidence("e", observes={"v": JsonValue("../package.json", "/version"), "doc": JsonValue(path="a.json")})')).toEqual([
            { parameter: 'v', kind: 'json', path: '../package.json', pointer: '/version' },
            { parameter: 'doc', kind: 'json', path: 'a.json' }
        ]);
    });

    test('an environment variable, whatever else it is given', () => {
        expect(observes('@evidence("e", observes={"stage": Env("DEPLOY_STAGE", display=True)})'))
            .toEqual([{ parameter: 'stage', kind: 'env', name: 'DEPLOY_STAGE' }]);
    });

    test('through the module, or under another name', () => {
        expect(observes('@jr.evidence("e", observes={"log": jr.File("a.log"), "ci": Variable("CI")})',
            'import jpipe_runner as jr\nfrom jpipe_runner import Env as Variable')).toEqual([
            { parameter: 'log', kind: 'file', path: 'a.log' },
            { parameter: 'ci', kind: 'env', name: 'CI' }
        ]);
    });

    test('imported from the module that defines them', () => {
        expect(observes('@evidence("e", observes={"log": File("a.log")})',
            'from jpipe_runner import evidence\nfrom jpipe_runner.observables import File')).toEqual([
            { parameter: 'log', kind: 'file', path: 'a.log' }
        ]);
    });

    test('spread over lines, with a comment, and adjacent literals joined', () => {
        expect(observes(`@evidence(
    "e",
    observes={
        "log": "build/" "tests.log",  # the CI's log
    },
    produces=["ok"],
)`)).toEqual([{ parameter: 'log', kind: 'file', path: 'build/tests.log' }]);
    });

    test('what only running the library could tell is kept as written', () => {
        expect(observes('@evidence("e", observes={"dns": Host("localhost"), "log": f"{ROOT}/a.log"})')).toEqual([
            { parameter: 'dns', kind: 'other', text: 'Host("localhost")' },
            { parameter: 'log', kind: 'other', text: expect.any(String) }
        ]);
        expect(observes('@evidence("e", observes=SOURCES)')).toEqual([{ parameter: '', kind: 'other', text: 'SOURCES' }]);
    });

    test('a path as Python reads the literal: escapes decoded, a raw string as written', () => {
        expect(observes(String.raw`@evidence("e", observes={"a": "\u0061.log", "q": "it\'s.md", "w": r"logs\a.log"})`)).toEqual([
            { parameter: 'a', kind: 'file', path: 'a.log' },
            { parameter: 'q', kind: 'file', path: "it's.md" },
            { parameter: 'w', kind: 'file', path: String.raw`logs\a.log` }
        ]);
    });

    test('a literal only Python could read, or bytes, is kept as written', () => {
        expect(observes(String.raw`@evidence("e", observes={"n": "\N{BULLET}.log", "b": b"a.log"})`).map(o => o.kind)).toEqual(['other', 'other']);
    });

    test('a value that only begins with a call is not that call', () => {
        expect(observes('@evidence("e", observes={"log": File("a.log") if USE_A else File("b.log"), "j": JsonValue("p.json")["x"]})')
            .map(o => o.kind)).toEqual(['other', 'other']);
    });

    test('nothing, for a step that declares nothing', () => {
        expect(observes('@evidence("e")')).toEqual([]);
    });
});

describe('a string literal, as Python decodes it', () => {
    test.each([
        [String.raw`plain`, 'plain'],
        [String.raw`a\nb`, 'a\nb'],
        [String.raw`\x41\u00e9\U0001F600`, 'Aé😀'],
        [String.raw`\101`, 'A'],
        [String.raw`back\\slash`, String.raw`back\slash`],
        [String.raw`\d stays`, String.raw`\d stays`]
    ])('%j is %j', (contents, value) => {
        expect(decoded(contents)).toBe(value);
    });

    test('an escape that cannot be decoded here is none', () => {
        expect(decoded(String.raw`\N{BULLET}`)).toBeUndefined();
        expect(decoded(String.raw`\xZZ`)).toBeUndefined();
    });
});
