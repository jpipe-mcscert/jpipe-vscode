import * as path from 'node:path';
import { describe, expect, test } from 'vitest';
import {
    bindSteps, bindingOf, candidates, designates, stepLabel, stepNote, stepProblem, stepsUnder, type ElementBinding, type LibraryStep
} from '../src/extension/runner/step-binding.js';
import {
    DEFAULT_RUNNER, cannotRun, dataflowFlag, jobsArguments, pythonPathDirectories, readJobs, readPythonPath, relaunchWithout, resolveRunner, runnerArguments, runsJobs,
    settingDirectory, streamsEvents
} from '../src/extension/runner/runner-invocation.js';
import manifest from '../package.json' with { type: 'json' };

/**
 * Preparing a run: which step implements which element, and how the runner is launched.
 *
 * The binding cases are jpipe-runner's own, from the "Binding" section of its authoring guide, so
 * the Outline agrees with what a run will do.
 */

const step = (ids: string[], functionName: string, kind: LibraryStep['kind'] = 'evidence'): LibraryStep =>
    ({ kind, ids, functionName, libraryUri: 'file:///w/steps.py', line: 0 });

describe('an id designates an element', () => {

    // The guide's table, for an element `rigor:r17:e_metric`.
    const ids = ['rigor:r17:e_metric'];
    test.each([
        ['rigor:r17:e_metric', 'rigor:r17:e_metric'],   // exact
        ['r17:e_metric', 'rigor:r17:e_metric'],         // a tail, cut at `:`
        ['e_metric', 'rigor:r17:e_metric'],
        ['metric', undefined],                          // part of a segment
        ['r17', undefined]                              // not a tail
    ])('%s → %s', (stepId, expected) => {
        expect(designates(stepId, 'rigor', ids)).toBe(expected);
    });

    test('an exact match wins over a tail', () => {
        expect(designates('e_metric', 'j', ['e_metric', 'j:x:e_metric'])).toBe('e_metric');
    });

    test('a tail shared by two elements designates neither, and may mean both', () => {
        expect(designates('e', 'j', ['j:a:e', 'j:b:e'])).toBeUndefined();
        expect(candidates('e', 'j', ['j:a:e', 'j:b:e'])).toEqual(['j:a:e', 'j:b:e']);
    });

    test('a qualified id names the justification, then the element', () => {
        expect(designates('release:release:e1', 'release', ['release:e1'])).toBe('release:e1');
    });

    // jpipe-runner's own cases (`tests/unit/test_binding.py`): an element answers to its aliases too.
    test('an alias designates the element it was merged into, exactly or by a tail', () => {
        const unified = ['rigor:unified_0', 'rigor:r17:e_metric', 'rigor:r18:e'] as const;
        const elements = [unified, 'rigor:C1'];
        expect(designates('rigor:r17:e_metric', 'rigor', elements)).toBe('rigor:unified_0');
        expect(designates('r18:e', 'rigor', elements)).toBe('rigor:unified_0');
        expect(designates('e_metric', 'rigor', elements)).toBe('rigor:unified_0');
        expect(designates('C1', 'rigor', elements)).toBe('rigor:C1');
    });

    test.each([
        ['through ids', ['rigor:r17:e', 'perf:r5:e']],
        ['through aliases', [['rigor:unified_0', 'rigor:r17:e'], ['perf:unified_1', 'perf:r5:e']]]
    ] as const)('a tail of two elements is ambiguous, %s', (_case, elements) => {
        expect(designates('e', 'j', elements)).toBeUndefined();
        expect(candidates('e', 'j', elements)).toHaveLength(2);
    });

    test('a tail of two ids of one element is not ambiguous', () => {
        expect(designates('e', 'rigor', [['rigor:unified_0', 'rigor:r17:e', 'perf:r5:e']])).toBe('rigor:unified_0');
    });

    test('an exact alias wins over another element\'s tail', () => {
        expect(designates('a:e', 'j', [['j:unified_0', 'a:e'], 'j:x:a:e'])).toBe('j:unified_0');
    });
});

describe('binding a model\'s elements', () => {

    test('each element gets the steps that designate it, by its id in the model; a step for another model is left out', () => {
        const bound = bindSteps('release', ['e1', 'e2', 's'], [
            step(['release:e1'], 'tests_pass'),
            step(['e2'], 'changelog_ok'),
            step(['release:s'], 'gates', 'strategy'),
            step(['other:e9'], 'elsewhere')
        ]);
        expect(bound.steps.get('e1')!.map(s => s.functionName)).toEqual(['tests_pass']);
        expect(bound.steps.get('e2')!.map(s => s.functionName)).toEqual(['changelog_ok']);
        expect(bound.steps.get('s')!.map(s => s.functionName)).toEqual(['gates']);
        expect(bound.steps.size).toBe(3);
        expect(bound.ambiguous.size).toBe(0);
    });

    test('a step\'s id that designates nothing leaves its other ids binding', () => {
        const bound = bindSteps('release', ['e1'], [step(['other:e9', 'release:e1'], 'shared')]);
        expect(bound.steps.get('e1')!.map(s => s.functionName)).toEqual(['shared']);
    });

    test('what an ambiguous id may mean is ambiguous, not unbound, when its step binds nothing', () => {
        const either = step(['e'], 'either');
        const bound = bindSteps('j', ['a:e', 'b:e', 'c'], [either]);
        expect(bound.steps.size).toBe(0);
        expect([...bound.ambiguous.keys()]).toEqual(['a:e', 'b:e']);
        expect(bound.ambiguous.get('a:e')).toEqual([{ step: either, id: 'e', elements: ['a:e', 'b:e'] }]);
        expect(stepsUnder(bindingOf(bound, 'a:e'))).toEqual([either]);
    });

    test('an ambiguous id is refused on the element its step binds by another id', () => {
        // The runner reports `V01E` for the id; only what it may mean is not contested.
        const first = step(['e', 'j:a:e'], 'first');
        const bound = bindSteps('j', ['a:e', 'b:e'], [first]);
        expect(bound.steps.get('a:e')).toEqual([first]);
        expect(bound.ambiguous.get('a:e')).toEqual([{ step: first, id: 'e', elements: ['a:e', 'b:e'] }]);
        expect(bound.ambiguous.has('b:e')).toBe(false);
        expect(stepsUnder(bindingOf(bound, 'a:e'))).toEqual([first]);
    });

    test('an element another step binds is not ambiguous', () => {
        const bound = bindSteps('j', ['a:e', 'b:e'], [step(['e'], 'either'), step(['b:e'], 'second')]);
        expect(bound.steps.get('b:e')!.map(s => s.functionName)).toEqual(['second']);
        expect([...bound.ambiguous.keys()]).toEqual(['a:e']);
    });

    test('an element implemented twice keeps both steps, as the runner will report', () => {
        const bound = bindSteps('j', ['e'], [step(['j:e'], 'one'), step(['e'], 'two')]);
        expect(bound.steps.get('e')!.map(s => s.functionName)).toEqual(['one', 'two']);
    });

    test('a step\'s aliases for one element bind it once', () => {
        const bound = bindSteps('j', ['e'], [step(['j:e', 'e'], 'one')]);
        expect(bound.steps.get('e')).toHaveLength(1);
    });

    test('a step whose ids designate two elements binds neither, and is kept under both', () => {
        const split = step(['e1', 'e2'], 'both');
        const bound = bindSteps('j', ['e1', 'e2', 'e3'], [split]);
        expect(bound.steps.size).toBe(0);
        expect(bound.divergent.get('e1')).toEqual([{ step: split, elements: ['e1', 'e2'] }]);
        expect(bound.divergent.get('e2')).toEqual([{ step: split, elements: ['e1', 'e2'] }]);
        expect(bound.divergent.has('e3')).toBe(false);
    });

    test('an element bound by its own step still lists one that designates it among others', () => {
        const split = step(['e1', 'e2'], 'both');
        const bound = bindSteps('j', ['e1', 'e2'], [split, step(['e1'], 'own')]);
        expect(bound.steps.get('e1')!.map(s => s.functionName)).toEqual(['own']);
        expect(stepsUnder(bindingOf(bound, 'e1')).map(s => s.functionName)).toEqual(['own', 'both']);
    });

    test('a step that designates two elements makes what its ambiguous id may mean ambiguous', () => {
        const bound = bindSteps('j', ['a:e', 'b:e', 'c', 'd'], [step(['e', 'c', 'd'], 'many')]);
        expect([...bound.ambiguous.keys()]).toEqual(['a:e', 'b:e']);
    });

    test('a step\'s tooltip says why the runner refuses it there, and nothing when it implements the element', () => {
        const split = step(['e1', 'e2'], 'both');
        const either = step(['x'], 'either');
        const own = step(['e1'], 'own');
        const bound = bindSteps('j', ['e1', 'e2', 'a:x', 'b:x'], [split, either, own]);
        expect(stepProblem(bindingOf(bound, 'e2'), split)).toBe('Its ids designate e1, e2, so it implements none of them: write one step for each');
        expect(stepProblem(bindingOf(bound, 'a:x'), either)).toBe('Its id "x" may mean a:x, b:x: use a longer id');
        expect(stepProblem(bindingOf(bound, 'e1'), own)).toBeUndefined();
    });

    test('a step written for a model a composition is built from binds the element it was merged into', () => {
        // `assemble(a, b)` merges `a:e` and `b:e` into `unified_0`, as `both` in the compiler's own examples.
        const both = [{ id: 'unified_0', aliases: ['a:e', 'b:e'] }, 'a:s', 'b:s', 'assembleConclusion'];
        const bound = bindSteps('both', both, [step(['a:e'], 'tests'), step(['b:s'], 'check', 'strategy')]);
        expect(bound.steps.get('unified_0')!.map(s => s.functionName)).toEqual(['tests']);
        expect(bound.steps.get('b:s')!.map(s => s.functionName)).toEqual(['check']);
        expect(bound.ambiguous.size).toBe(0);
    });

    test('a tail an id and another element\'s alias share is ambiguous', () => {
        const either = step(['e'], 'either');
        const bound = bindSteps('j', [{ id: 'unified_0', aliases: ['a:e'] }, 'c:e'], [either]);
        expect(bound.steps.size).toBe(0);
        expect([...bound.ambiguous.keys()]).toEqual(['unified_0', 'c:e']);
    });

    test('a step\'s ids that are aliases of one element bind it once', () => {
        const bound = bindSteps('both', [{ id: 'unified_0', aliases: ['a:e', 'b:e'] }], [step(['a:e', 'b:e'], 'tests')]);
        expect(bound.steps.get('unified_0')).toHaveLength(1);
        expect(bound.divergent.size).toBe(0);
    });

    test('an override of a template\'s @support binds through its qualified id', () => {
        const bound = bindSteps('release', ['Signoff:review'], [step(['review'], 'reviewed')]);
        expect(bound.steps.get('Signoff:review')!.map(s => s.functionName)).toEqual(['reviewed']);
    });
});

describe('what an Outline row says', () => {

    test('a step reads as the function the runner will call', () => {
        expect(stepLabel(step(['e'], 'tests_pass'))).toBe('tests_pass()');
        expect(stepLabel({ kind: 'evidence', ids: ['e'], libraryUri: 'file:///w/steps.py', line: 0 })).toBe('step');
    });

    test('an inherited element is reached by a step written for its own id', () => {
        const bound = bindSteps('release', ['e1', 'lib:Signoff:s'], [step(['s'], 'sign', 'strategy')]);
        expect(bound.steps.get('lib:Signoff:s')!.map(s => s.functionName)).toEqual(['sign']);
    });

    const binding = (over: Partial<ElementBinding> = {}): ElementBinding => ({ steps: [], divergent: [], ambiguous: [], ...over });
    const one = step(['e'], 'tests_pass');
    const split = { step: step(['e', 'f'], 'both'), elements: ['e', 'f'] };
    const unclear = { step: step(['x'], 'either'), id: 'x', elements: ['a:x', 'b:x'] };

    test.each([
        ['nothing before any library is checked', 'evidence', binding(), false, undefined],
        ['nothing when one step implements it, which is a row of its own', 'evidence', binding({ steps: [one] }), true, undefined],
        ['that two steps claim it', 'evidence', binding({ steps: [step(['e'], 'a'), step(['e'], 'b')] }), true, '2 steps'],
        ['that a required element has no step', 'strategy', binding(), true, 'no step'],
        ['that a required element has no step, with no binding at all', 'strategy', undefined, true, 'no step'],
        ['nothing for an optional element without one', 'conclusion', binding(), true, undefined],
        ['nothing for an @support, which is never run', 'support', binding(), true, undefined],
        ['that a step\'s id is ambiguous, rather than no step', 'evidence', binding({ ambiguous: [unclear] }), true, 'ambiguous step id'],
        ['that a step\'s id is ambiguous, for an optional element too', 'conclusion', binding({ ambiguous: [unclear] }), true, 'ambiguous step id'],
        ['nothing about it before any library is checked', 'evidence', binding({ ambiguous: [unclear] }), false, undefined],
        ['that a step designates it along with others', 'evidence', binding({ divergent: [split] }), true, 'step for 2 elements'],
        ['that, though its own step implements it', 'evidence', binding({ steps: [one], divergent: [split] }), true, 'step for 2 elements'],
        ['that, for an optional element too', 'conclusion', binding({ divergent: [split] }), true, 'step for 2 elements'],
        ['that, rather than an ambiguous id', 'evidence', binding({ divergent: [split], ambiguous: [unclear] }), true, 'step for 2 elements'],
        ['that its own step has an ambiguous id', 'evidence', binding({ steps: [one], ambiguous: [unclear] }), true, 'ambiguous step id']
    ])('%s', (_case, kind, of, checked, note) => {
        expect(stepNote(kind as string, of as ElementBinding | undefined, checked as boolean)).toBe(note);
    });
});

describe('launching the runner', () => {

    test('a named program is used as written, with ~ expanded', () => {
        expect(resolveRunner('~/bin/jpipe-runner', '/home/me')).toBe(path.join('/home/me', 'bin', 'jpipe-runner'));
        expect(resolveRunner('  /opt/tools/jpipe-runner ', '/home/me')).toBe('/opt/tools/jpipe-runner');
    });

    test('with none named, it is jpipe-runner from PATH', () => {
        expect(resolveRunner('', '/home/me')).toBe(DEFAULT_RUNNER);
    });

    test('one --library per library, then the compiled justification', () => {
        expect(runnerArguments(['/w/a.py', '/w/b.py'], '/tmp/release.json'))
            .toEqual(['-l', '/w/a.py', '-l', '/w/b.py', '/tmp/release.json']);
    });

    // The runner makes nothing importable by itself: a library importing a module of the project needs its folder.
    test('one -p per folder the libraries import from, before the justification', () => {
        expect(runnerArguments(['/w/steps/a.py'], '/tmp/release.json', ['/w/justifications', '/w/src']))
            .toEqual(['-l', '/w/steps/a.py', '-p', '/w/justifications', '-p', '/w/src', '/tmp/release.json']);
    });

    test('a folder a setting names is relative to the workspace folder, or absolute, with ~ expanded', () => {
        const root = path.resolve('/w/project');
        expect(settingDirectory('justifications', root, '/home/me')).toBe(path.join(root, 'justifications'));
        expect(settingDirectory(' justifications/ ', root, '/home/me')).toBe(path.join(root, 'justifications'));
        expect(settingDirectory('.', root, '/home/me')).toBe(root);
        expect(settingDirectory('../shared', root, '/home/me')).toBe(path.resolve('/w/shared'));
        expect(settingDirectory(path.resolve('/opt/steps'), root, '/home/me')).toBe(path.resolve('/opt/steps'));
        expect(settingDirectory('~/steps', root, '/home/me')).toBe(path.resolve('/home/me', 'steps'));
    });

    test('an empty working directory is the workspace folder', () => {
        expect(settingDirectory('', '/w/project', '/home/me')).toBe('/w/project');
        expect(settingDirectory('   ', '/w/project', '/home/me')).toBe('/w/project');
    });

    test('the python path is read in order, empty entries left out', () => {
        expect(readPythonPath(['justifications', ' src ', ''])).toEqual({ entries: ['justifications', 'src'], invalid: false });
        expect(readPythonPath(undefined)).toEqual({ entries: [], invalid: false });
        expect(readPythonPath([])).toEqual({ entries: [], invalid: false });
    });

    test('a folder the python path names twice is passed once, under the entry that names it first', () => {
        const root = path.resolve('/w/project');
        expect(pythonPathDirectories(['src', 'lib', 'src/', './src'], root, '/home/me')).toEqual([
            { entry: 'src', directory: path.join(root, 'src') },
            { entry: 'lib', directory: path.join(root, 'lib') }
        ]);
    });

    test('a runner command written as a relative path is the workspace folder\'s, wherever the run starts', () => {
        const root = path.resolve('/w/project');
        expect(resolveRunner('.venv/bin/jpipe-runner', '/home/me', root)).toBe(path.join(root, '.venv', 'bin', 'jpipe-runner'));
        // A name is found on PATH, and a full path is itself.
        expect(resolveRunner('jpipe-runner', '/home/me', root)).toBe('jpipe-runner');
        expect(resolveRunner('', '/home/me', root)).toBe(DEFAULT_RUNNER);
        expect(resolveRunner(path.resolve('/opt/tools/jpipe-runner'), '/home/me', root)).toBe(path.resolve('/opt/tools/jpipe-runner'));
    });

    test('a python path that is not a list of texts is said, and what can be read is kept', () => {
        expect(readPythonPath('justifications')).toEqual({ entries: [], invalid: true });
        expect(readPythonPath(null)).toEqual({ entries: [], invalid: true });
        expect(readPythonPath(['src', 3])).toEqual({ entries: ['src'], invalid: true });
    });

    test('jpipe-runner 4.0 draws the dataflow with --dataflow', () => {
        // Its --diagram draws the argument alone, without the files and values.
        expect(dataflowFlag('4.0.0')).toBe('--dataflow');
        expect(dataflowFlag('4.0.3')).toBe('--dataflow');
        expect(dataflowFlag('4.0.1rc1')).toBe('--dataflow');
    });

    test('the releases after it draw it with --diagram, and refuse --dataflow', () => {
        expect(dataflowFlag('4.1.0')).toBe('--diagram');
        expect(dataflowFlag('4.1.0.dev0')).toBe('--diagram');
        expect(dataflowFlag('5.0.0rc1')).toBe('--diagram');
    });

    test('a runner whose release is unknown is asked for --diagram, which every release accepts', () => {
        // On 4.0 that draws less; --dataflow on a later release would stop every run.
        expect(dataflowFlag(undefined)).toBe('--diagram');
        expect(dataflowFlag('')).toBe('--diagram');
        expect(dataflowFlag('installed')).toBe('--diagram');
    });

    test('4.1 and the releases after it stream their events, development builds included', () => {
        expect(streamsEvents('4.1.0')).toBe(true);
        expect(streamsEvents('4.1.0.dev0')).toBe(true);
        expect(streamsEvents('4.2.3')).toBe(true);
        expect(streamsEvents('5.0.0rc1')).toBe(true);
    });

    test('4.0 does not, and neither is a runner whose release is unknown asked: the option would stop it', () => {
        expect(streamsEvents('4.0.3')).toBe(false);
        expect(streamsEvents('3.6.0')).toBe(false);
        expect(streamsEvents(undefined)).toBe(false);
        expect(streamsEvents('')).toBe(false);
        expect(streamsEvents('installed')).toBe(false);
        expect(streamsEvents('4')).toBe(false);
    });

    const asked = (drew: boolean, streamed: boolean, jobs = false) => ({ drew, streamed, jobs });

    test('a runner that refuses --events is launched again without it: a 4.1 build from before the option', () => {
        expect(relaunchWithout(2, asked(true, true))).toBe('events');
        expect(relaunchWithout(2, asked(false, true))).toBe('events');
        // Not asked for the events, a usage error is the user's to read.
        expect(relaunchWithout(2, asked(true, false))).toBeUndefined();
    });

    // Only a 4.4 build is asked for --jobs, and every 4.4 build knows --events: what it refused is --jobs.
    test('a runner that refuses --jobs is launched again without it: a 4.4 build from before the option', () => {
        expect(relaunchWithout(2, asked(true, true, true))).toBe('jobs');
        expect(relaunchWithout(2, asked(false, false, true))).toBe('jobs');
        expect(relaunchWithout(4, asked(false, true, true))).toBeUndefined();
    });

    test('a runner that cannot draw is launched again without the drawing', () => {
        expect(relaunchWithout(4, asked(true, true))).toBe('drawing');
        expect(relaunchWithout(4, asked(true, true, true))).toBe('drawing');
        expect(relaunchWithout(4, asked(false, true))).toBeUndefined();
    });

    test('any other end is not launched again', () => {
        for (const code of [0, 1, 3, 42, undefined]) expect(relaunchWithout(code, asked(true, true, true))).toBeUndefined();
    });

    test('a template cannot be run', () => {
        expect(cannotRun('template', 'Signoff')).toContain('abstract');
        expect(cannotRun('justification', 'Release')).toBeUndefined();
        expect(cannotRun(undefined, 'Release')).toBeUndefined();
    });
});

describe('the jobs setting (#136)', () => {

    test('4.4 and the releases after it run several steps at once, development builds included', () => {
        for (const release of ['4.4.0', '4.4.0.dev0', '4.5.1', '5.0.0rc1']) expect(runsJobs(release), release).toBe(true);
    });

    test('older releases, and a runner whose release is unknown, are not asked: the option would stop them', () => {
        for (const release of ['4.3.0', '4.1.0', '4.0.3', '4', '', 'installed', undefined]) expect(runsJobs(release), String(release)).toBe(false);
    });

    test('a check calls no step, so it is not asked either', () => {
        expect(runsJobs('4.4.0', true)).toBe(false);
    });

    test('is auto unless it says otherwise', () => {
        expect(readJobs(undefined)).toEqual({ jobs: 'auto', invalid: false });
        expect(readJobs(null)).toEqual({ jobs: 'auto', invalid: false });
        expect(readJobs('auto')).toEqual({ jobs: 'auto', invalid: false });
    });

    test('is a whole number of at least 1, written as a number or as text', () => {
        expect(readJobs(4)).toEqual({ jobs: 4, invalid: false });
        expect(readJobs('4')).toEqual({ jobs: 4, invalid: false });
        expect(readJobs('12')).toEqual({ jobs: 12, invalid: false });
        expect(readJobs(1)).toEqual({ jobs: 1, invalid: false });
    });

    test('runs as auto when it is anything else, and says it is', () => {
        for (const value of [0, -2, 2.5, '0', '04', ' 4', 'two', '4 jobs', 'AUTO', '', true, {}]) {
            expect(readJobs(value), JSON.stringify(value)).toEqual({ jobs: 'auto', invalid: true });
        }
    });

    test('is accepted by the Settings editor exactly when it is read as written', () => {
        const property = manifest.contributes.configuration
            .flatMap(group => Object.entries(group.properties))
            .find(([id]) => id === 'jpipe.runner.jobs')![1] as { default: string; pattern: string };
        expect(property.default).toBe('auto');
        const pattern = new RegExp(property.pattern);
        for (const value of ['auto', '1', '4', '64', '0', '04', ' 4', '-1', '2.5', 'two', 'AUTO', '']) {
            expect(pattern.test(value), value).toBe(!readJobs(value).invalid);
        }
    });

    test('is passed to the runner as it is, auto counting the processors itself', () => {
        expect(jobsArguments('auto', 8)).toEqual({ args: ['--jobs', 'auto'] });
        expect(jobsArguments(1, 8)).toEqual({ args: ['--jobs', '1'] });
        expect(jobsArguments(8, 8)).toEqual({ args: ['--jobs', '8'] });
    });

    test('is lowered to the processors there are, saying from what', () => {
        expect(jobsArguments(32, 8)).toEqual({ args: ['--jobs', '8'], loweredFrom: 32 });
        expect(jobsArguments(2, 0)).toEqual({ args: ['--jobs', '1'], loweredFrom: 2 });
    });
});
