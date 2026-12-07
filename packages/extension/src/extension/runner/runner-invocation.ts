/**
 * Launching jpipe-runner: which program, and with what arguments. No VS Code, so it is tested.
 *
 * The runner is a Python program, installed in the workspace's own environment beside the
 * packages its steps import; `python-environment.ts` decides which that is. What is here is the
 * other mode, a program the user names, and what is common to both.
 */
import * as path from 'node:path';
import { expandTilde } from '../compiler/compiler-invocation.js';
import { runnerHas } from '../requirements.js';

/**
 * The task type runs and environment fixes are launched as, contributed in `package.json`'s
 * `taskDefinitions`.
 */
export const RUN_TASK_TYPE = 'jpipe';

/** The library-selection setting: workspace paths of the checked step libraries. */
export const LIBRARIES_SETTING = 'runner.libraries';
/** Where models are run: the workspace's own environment, or a program the user names. */
export const ENVIRONMENT_SETTING = 'runner.environment';
export type EnvironmentMode = 'workspace' | 'command';
/** The runner program, in `command` mode. */
export const RUNNER_COMMAND_SETTING = 'runner.command';
/** Whether the editor is pointed at the workspace's environment. */
export const SELECT_IN_EDITOR_SETTING = 'runner.selectInEditor';
/** The jpipe-runner release the workspace's environment is to have, or empty for any recent enough. */
export const VERSION_SETTING = 'runner.version';
/** Whether runs use a local jpipe-runner checkout rather than a published release, for work on the runner. */
export const DEVELOPMENT_SETTING = 'runner.developmentMode';
/** That checkout, in development mode. */
export const LOCAL_SOURCE_SETTING = 'runner.localSource';
/** The branch of it to install, in development mode; empty for its working copy, as it stands. */
export const LOCAL_BRANCH_SETTING = 'runner.localBranch';
/** Whether setting the environment up is offered unasked. */
export const OFFER_SETUP_SETTING = 'runner.offerSetup';
/** How many steps a run may run at a time: `auto`, or a number. */
export const JOBS_SETTING = 'runner.jobs';

/** The folder runs start in, when it is not the workspace folder. */
export const WORKING_DIRECTORY_SETTING = 'runner.workingDirectory';
/** The folders step libraries import the project's own modules from. */
export const PYTHON_PATH_SETTING = 'runner.pythonPath';

export const DEFAULT_RUNNER = 'jpipe-runner';

/**
 * The runner program in `command` mode: the one named, with `~` expanded, else `jpipe-runner` from
 * `PATH`. One written as a relative path (`.venv/bin/jpipe-runner`) is a file of `base`, the
 * workspace folder, or the model's own outside a workspace, wherever the run starts: the working
 * directory setting does not move it.
 */
export function resolveRunner(configured: string, home: string, base?: string): string {
    const program = configured.trim() ? expandTilde(configured.trim(), home) : DEFAULT_RUNNER;
    const isPath = program.includes('/') || program.includes(path.sep);
    return base !== undefined && isPath ? path.resolve(base, program) : program;
}

/** The option that asks jpipe-runner to draw the run's dataflow. */
export type DataflowFlag = '--dataflow' | '--diagram';

/**
 * Which option draws the dataflow, for the jpipe-runner release that will run (`4.0.0`,
 * `4.1.0.dev0`, `5.0.0rc1`).
 *
 * 4.0 drew two diagrams: `--diagram` the argument alone, `--dataflow` the argument with the files
 * and values its steps declare. The releases after it draw one, the dataflow, with `--diagram`,
 * and refuse `--dataflow` as an unknown option, so nothing runs (jpipe-runner ADR-0029). So 4.0.x
 * is asked for `--dataflow`, and everything else for `--diagram`, an unknown release included —
 * a runner named in the settings that does not answer `--version`, or a source checkout with no
 * version. On a 4.0 runner that draws the argument without its files and values; `--dataflow` on
 * a later one would stop every run (jpipe-vscode ADR-VSC-0031).
 */
export function dataflowFlag(runnerRelease: string | undefined): DataflowFlag {
    const [major, minor] = (runnerRelease ?? '').split('.').map(part => Number.parseInt(part, 10));
    return major === 4 && minor === 0 ? '--dataflow' : '--diagram';
}

/**
 * Whether the jpipe-runner release that will run streams its events with `--events PATH`: 4.1 and
 * later do (jpipe-runner ADR-0030), their development builds included (`4.1.0.dev0`).
 *
 * An unknown release is not asked, the reverse of `dataflowFlag`'s choice: a runner that does not
 * know the option stops before anything runs, while a run without its events is only shown when
 * it ends, as before (jpipe-vscode ADR-VSC-0033).
 */
export function streamsEvents(runnerRelease: string | undefined): boolean {
    return runnerHas(runnerRelease, 'events');
}

/** How many steps a run may run at a time, as the setting says: one per CPU, or a number. */
export type Jobs = 'auto' | number;

/**
 * The jobs setting, read: `auto`, or a whole number of at least 1, written as a number or as
 * text (`4` or `"4"`). Anything else is `invalid`, and runs as `auto`, the default.
 */
export function readJobs(value: unknown): { jobs: Jobs; invalid: boolean } {
    if (value === undefined || value === null || value === 'auto') return { jobs: 'auto', invalid: false };
    // As the setting's pattern in package.json has it, so that what the Settings editor accepts is what runs.
    const text = typeof value === 'number' || typeof value === 'string' ? String(value) : '';
    return /^[1-9]\d*$/.test(text) ? { jobs: Number.parseInt(text, 10), invalid: false } : { jobs: 'auto', invalid: true };
}

/**
 * Whether the jpipe-runner release that will run takes `--jobs`: 4.4 and later do (jpipe-runner
 * ADR-0038), their development builds included. An older one, or one whose release is unknown,
 * refuses the option and runs nothing, so it is run as before, one step at a time. A check calls
 * no step, so it is not asked either.
 */
export function runsJobs(runnerRelease: string | undefined, check = false): boolean {
    return !check && runnerHas(runnerRelease, 'jobs');
}

/**
 * The `--jobs` option for `jobs`, and the number it was lowered from when the setting asked for
 * more steps at a time than there are CPUs (`cores`, those this editor may use): `--jobs N` runs
 * up to N steps at once, each on a thread of its own, and more threads than CPUs only make them
 * wait for one another. `auto` is the runner's own count, one per CPU it may use.
 */
export function jobsArguments(jobs: Jobs, cores: number): { args: string[]; loweredFrom?: number } {
    if (jobs === 'auto') return { args: ['--jobs', 'auto'] };
    const cap = Math.max(1, Math.floor(cores));
    return jobs > cap ? { args: ['--jobs', String(cap)], loweredFrom: jobs } : { args: ['--jobs', String(jobs)] };
}

/** What jpipe-runner exits with when its command line is wrong, an unknown option among them. */
export const USAGE_EXIT = 2;
/**
 * What it exits with when a file could not be read or written: a diagram among them, which
 * includes a drawing that needs Graphviz when it is not installed.
 */
export const FILE_PROBLEM_EXIT = 4;

/** What a launch asked the runner for besides its report, that it may have refused. */
export interface AskedOptions {
    /** A drawing of the run: `--diagram`, or `--dataflow` on 4.0, which needs Graphviz. */
    drew: boolean;
    /** Its events, `--events`, of a build that may not know them (`runnerMayLack`). */
    streamed: boolean;
    /** Several steps at a time, `--jobs`, of a build that may not know them (`runnerMayLack`). */
    jobs: boolean;
}

/**
 * What to launch a run again without, when it ended with `exitCode` and no report, having asked
 * for `asked`; `undefined` when launching it again would end the same way. Nothing ran in either
 * case, so launching again costs nothing.
 *
 * - **The jobs**, on a usage error: a development build of 4.4 from before `--jobs` reports the
 *   release that has it, and refuses the option. Every 4.4 build knows `--events`, so the jobs are
 *   what it refused. A usage error from a release that has both is the user's to read.
 * - **The events**, on a usage error: a development build of 4.1 from before `--events` reports
 *   the release that has it, and refuses the option.
 * - **The drawing**, when a file could not be written: most often, Graphviz is missing.
 */
export function relaunchWithout(exitCode: number | undefined, asked: AskedOptions): 'jobs' | 'events' | 'drawing' | undefined {
    if (exitCode === USAGE_EXIT) {
        if (asked.jobs) return 'jobs';
        if (asked.streamed) return 'events';
    }
    if (asked.drew && exitCode === FILE_PROBLEM_EXIT) return 'drawing';
    return undefined;
}

/**
 * The folder a runner setting names: `written` relative to `base`, the workspace folder, or
 * absolute, with `~` expanded; `base` itself when the setting is empty.
 *
 * Relative to the workspace folder whatever the working directory is, as the libraries setting
 * is, so that an entry means the same folder before and after the working directory is set.
 */
export function settingDirectory(written: string, base: string, home: string): string {
    const text = written.trim();
    return text ? path.resolve(base, expandTilde(text, home)) : base;
}

/**
 * The python path setting, read: its entries that name something, in order. `invalid` when it is
 * not a list of texts; what cannot be read is left out. Two entries may name one folder (`src`,
 * `./src`): `pythonPathDirectories` keeps it once.
 */
export function readPythonPath(value: unknown): { entries: string[]; invalid: boolean } {
    // Unset is `undefined`; a `null` written in settings.json is a value, and not a list.
    if (value === undefined) return { entries: [], invalid: false };
    if (!Array.isArray(value)) return { entries: [], invalid: true };
    const texts = value.filter((entry): entry is string => typeof entry === 'string');
    const entries = texts.map(entry => entry.trim()).filter(entry => entry !== '');
    return { entries, invalid: texts.length !== value.length };
}

/** The folders `entries` of the python path name (`settingDirectory`), in order, each once, with the entry that names it first. */
export function pythonPathDirectories(entries: readonly string[], base: string, home: string): { entry: string; directory: string }[] {
    const named = new Map<string, string>();
    for (const entry of entries) {
        const directory = settingDirectory(entry, base, home);
        if (!named.has(directory)) named.set(directory, entry);
    }
    return [...named].map(([directory, entry]) => ({ entry, directory }));
}

/**
 * `-l` once per library, `-p` once per python path directory, then the compiled justification, as
 * `jpipe-runner --help` documents. The runner makes nothing else importable, not the working
 * directory and not a library's own folder (its `docs/cli.md`): a library that imports a module
 * of the project needs that module's folder here.
 */
export function runnerArguments(libraries: readonly string[], justification: string, pythonPath: readonly string[] = []): string[] {
    return [...libraries.flatMap(library => ['-l', library]), ...pythonPath.flatMap(directory => ['-p', directory]), justification];
}

/** Why a model cannot be run, or `undefined` if it can. */
export function cannotRun(kind: 'justification' | 'template' | undefined, name: string): string | undefined {
    if (kind === 'template') {
        return `${name} is a template, which is abstract: run a justification that implements it.`;
    }
    return undefined;
}
