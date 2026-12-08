import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { JpipeLogger } from '../logger.js';
import { unsavedReason } from '../document-selector.js';
import { messageOf } from '../../shared/errors.js';
import { underWay } from '../../shared/run-kind.js';
import { findDiagramName } from '../compiler/compiler-invocation.js';
import { ImageFormat, type ImageGenerator } from '../compiler/image-generator.js';
import { CompilerTooOldError, runnerMayLack } from '../requirements.js';
import type { Model } from '../models-view/models-tree.js';
import type { ModelsView } from '../models-view/models-view.js';
import type { LibrariesView } from './libraries-view.js';
import { MODELS_VIEW_ID, sameFile } from '../models-view/models-view.js';
import {
    JOBS_SETTING, PYTHON_PATH_SETTING, RUNNER_COMMAND_SETTING, RUN_TASK_TYPE, WORKING_DIRECTORY_SETTING, cannotRun, dataflowFlag, jobsArguments,
    pythonPathDirectories, readJobs, readPythonPath, relaunchWithout, resolveRunner, runnerArguments, runsJobs, settingDirectory, streamsEvents, type DataflowFlag
} from './runner-invocation.js';
import type { RunnerEnvironment } from './environment.js';
import { fixLabel, moduleInvocation, runnablePython, statusMessage, type Command } from './python-environment.js';
import type { LibraryStep } from './step-binding.js';
import { compiledLabels, parseReport, verdictSentence, withReport, type RunReport } from './run-report.js';
import { followEvents, type EventFollower } from './run-events.js';
import type { RunSession } from './run-session.js';
import type { RunPanel } from './run-panel.js';
import type { Notice } from '../../shared/run-protocol.js';

export interface RunDeps {
    context: vscode.ExtensionContext;
    logger: JpipeLogger;
    imageGenerator: ImageGenerator;
    libraries: LibrariesView;
    models: ModelsView;
    environment: RunnerEnvironment;
    session: RunSession;
    panel: RunPanel;
}

/**
 * Save what a run reads: the compiler and the runner read files, not editors. That is the model,
 * the libraries the run loads, and every other jPipe file with unsaved changes, since the model
 * may load any of them and the run must be of the model as the editor shows it. The file that
 * could not be saved, if one could not.
 *
 * Scaffold Step Library… saves the same way, with no library: the compiler writes its stubs from
 * the files as they are saved.
 */
export async function saveInputs(document: vscode.TextDocument, libraries: readonly vscode.Uri[] = []): Promise<vscode.Uri | undefined> {
    const loaded = new Set(libraries.map(uri => uri.toString()));
    // A jPipe editor not saved yet is no input: no file loads it, and saving it would ask where.
    const inputs = new Set([document, ...vscode.workspace.textDocuments
        .filter(open => (open.languageId === 'jpipe' && open.uri.scheme === 'file') || loaded.has(open.uri.toString()))]);
    const unsaved = [...inputs].filter(input => input.isDirty);
    const saved = await Promise.all(unsaved.map(input => input.save()));
    return unsaved.find((_, i) => !saved[i])?.uri;
}

/**
 * Compile `name` to the JSON the runner reads, and name the file the runner's report goes to.
 * `undefined` when the model does not compile, which the user has then been told.
 *
 * The compiler writes the file itself: what it prints is for a reader, banner included, and is
 * not the JSON.
 */
async function compile(
    deps: RunDeps,
    token: number,
    document: vscode.TextDocument,
    name: string
): Promise<RunFiles | undefined> {
    const folder = await runFolder(deps.context);
    try {
        const compiled = vscode.Uri.joinPath(folder, `${name}.json`);
        await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: `Compiling ${name}…` },
            () => deps.imageGenerator.generate(false, ImageFormat.JSON, document, name, compiled));
        return {
            folder,
            compiled,
            report: vscode.Uri.joinPath(folder, `${name}.report.json`),
            dataflow: vscode.Uri.joinPath(folder, `${name}-dataflow.svg`),
            events: attempt => vscode.Uri.joinPath(folder, `${name}.${attempt}.events.jsonl`)
        };
    } catch (err: unknown) {
        deps.logger.warn(`${name} could not be compiled: ${messageOf(err)}`);
        // A compiler too old is not a problem with the model: the Problems view would be empty.
        deps.session.endWith(token, 'blocked', {
            text: `${name} could not be compiled, so it cannot be run: ${messageOf(err)}`,
            action: err instanceof CompilerTooOldError
                ? { label: 'Check jPipe Installation', id: 'checkInstallation' }
                : { label: 'Show Problems', id: 'showProblems' }
        });
        await discard(folder);
        return undefined;
    }
}

/** The files of one run, all in its own folder: the compiled model, and what the runner writes. */
interface RunFiles {
    folder: vscode.Uri;
    compiled: vscode.Uri;
    report: vscode.Uri;
    /** The drawing of the run's dataflow (jpipe-runner ADR-0022). */
    dataflow: vscode.Uri;
    /**
     * The events the runner writes as the run goes (jpipe-runner ADR-0030), a file for each launch:
     * a launch again never reads an earlier one's lines.
     */
    events: (attempt: number) => vscode.Uri;
}

/**
 * Run a justification with jpipe-runner: the ▶ button.
 *
 * The model is the one given (a Models row, or the run panel's own), or else the one the cursor is
 * in. It is compiled to JSON by the jPipe compiler — the same call as Export as JSON — and the
 * runner is launched as a VS Code task, the way it would be in CI, and asked to write its JSON
 * report to a file (`--report`) and to draw the run's dataflow. The run panel opens as the run
 * starts and shows it under way, then its drawing and verdict, and the Results view lists the
 * report (jpipe-vscode ADR-VSC-0029, ADR-VSC-0031). What stops a run before it starts — no library
 * checked, a model that does not compile, no environment to run in — is said in the panel too.
 * The task's terminal is where the steps print; it stays in the background unless the run ended
 * without a report, which is when what the runner printed is all there is to read.
 *
 * The run's working directory is the workspace folder, where a project's artifacts are laid out
 * from, unless the working directory setting names another; and the libraries import the
 * project's own modules from the folders the python path setting lists, the runner making nothing
 * importable by itself (`runPlace`, jpipe-vscode ADR-VSC-0037).
 *
 * A `check` is the same with `--dry-run`: the runner validates the checked libraries against the
 * model and calls no step.
 */
export async function runModel(deps: RunDeps, target?: Model, check = false): Promise<void> {
    const subject = await resolveSubject(deps, target);
    if (!subject) return;
    const { document, name } = subject;

    const reason = cannotRun(subject.kind, name);
    if (reason) {
        void vscode.window.showWarningMessage(reason);
        return;
    }

    // The libraries and their steps as this run loads them: the libraries checked may change while
    // it runs. What it reads is saved before it begins, so that its own saves are not changes made
    // since it began, which would put it out of date (ADR-VSC-0031).
    // The libraries are found in the background, and found again on Refresh: until they are,
    // none would count as checked, and the run would be refused for want of one.
    await deps.libraries.ready();
    const libraries = deps.libraries.checkedLibraries();
    const steps = deps.libraries.checkedSteps();
    const unsaved = libraries.length > 0 ? await saveInputs(document, libraries.map(library => library.uri)) : undefined;
    const token = deps.session.begin(name, document.uri.toString(), check, libraries.map(library => ({
        path: library.uri.fsPath,
        display: vscode.workspace.asRelativePath(library.uri)
    })));
    deps.panel.reveal();
    if (libraries.length === 0) {
        deps.session.endWith(token, 'blocked', {
            text: 'No step library is checked. Check the libraries this run should load in the jPipe Libraries view.',
            action: { label: 'Show Libraries', id: 'showLibraries' }
        });
        return;
    }
    if (unsaved) {
        deps.session.endWith(token, 'blocked', {
            text: `${name} was not ${check ? 'checked' : 'run'}: ${vscode.workspace.asRelativePath(unsaved)} could not be saved, and a run reads files as they are saved.`,
            action: null
        });
        return;
    }
    const place = await runPlace(deps, document);
    if ('problem' in place) {
        deps.session.endWith(token, 'blocked', {
            text: `${name} was not ${check ? 'checked' : 'run'}: ${place.problem}`,
            action: { label: 'Open Settings', id: 'openSettings' }
        });
        return;
    }
    const files = await compile(deps, token, document, name);
    if (!files) return;
    try {
        await launchUntilDone(deps, token, { document, name, check, libraries: libraries.map(library => library.uri.fsPath), steps, ...place }, files);
    } finally {
        await discard(files.folder);
    }
}

/** Where a run runs, and where its libraries import the project's own modules from. */
interface RunPlace {
    /** The runner's working directory: what a step's relative path, and the report's, start from. */
    cwd: string;
    /** The folders passed as `-p`, absolute. */
    pythonPath: string[];
}

/**
 * Where a model's runs run, as the working directory and python path settings say, or why they
 * cannot: a folder one of them names is not there. Both are written relative to the workspace
 * folder (`settingDirectory`), and checked here rather than left to the runner, which stops with
 * a line in a terminal and no report.
 */
async function runPlace(deps: RunDeps, document: vscode.TextDocument): Promise<RunPlace | { problem: string }> {
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    const base = folder?.uri.fsPath ?? path.dirname(document.uri.fsPath);
    const settings = vscode.workspace.getConfiguration('jpipe', folder?.uri);
    const isDirectory = async (directory: string): Promise<boolean> =>
        fs.stat(directory).then(stats => stats.isDirectory(), () => false);

    const written = settings.get<unknown>(WORKING_DIRECTORY_SETTING, '');
    if (typeof written !== 'string') {
        return { problem: `the working directory set for runs, ${JSON.stringify(written)}, is not the name of a folder, written as text.` };
    }
    const cwd = settingDirectory(written, base, os.homedir());
    if (!await isDirectory(cwd)) {
        return { problem: `the working directory set for runs, ${JSON.stringify(written)}, is not a folder (${cwd}).` };
    }
    const setting = settings.get<unknown>(PYTHON_PATH_SETTING, []);
    const { entries, invalid } = readPythonPath(setting);
    if (invalid) {
        // A run without the folders the user meant would fail as if the setting were not there.
        return { problem: `the python path set for runs, ${JSON.stringify(setting)}, is not a list of folders, each written as text.` };
    }
    const pythonPath: string[] = [];
    for (const { entry, directory } of pythonPathDirectories(entries, base, os.homedir())) {
        // Sequential by nature, hence the await in a loop: the first entry that is not a folder is the one said.
        if (!await isDirectory(directory)) { // NOSONAR
            return { problem: `the python path set for runs lists ${JSON.stringify(entry)}, which is not a folder (${directory}).` };
        }
        pythonPath.push(directory);
    }
    return { cwd, pythonPath };
}

/**
 * Launch the runner on a compiled model, and once more each time it refuses what it was asked for
 * besides its report (`endedWithoutReport`), without it. Each launch has a token of its own
 * (`RunSession.relaunch`), so what an earlier one writes late is dropped, as a run that another has
 * taken the place of is. Each launch asks for less than the one before, so they are few.
 */
async function launchUntilDone(deps: RunDeps, token: number, run: Run, files: RunFiles): Promise<void> {
    let launched: number | undefined = token;
    let asked: Asked | undefined = { draw: true, stream: true, jobs: true };
    let attempt = 0;
    while (launched !== undefined && asked) {
        attempt++;
        // Sequential by nature, hence the await in a loop: each launch asks for what the one before did not refuse.
        asked = await launch(deps, launched, run, files, asked, attempt); // NOSONAR
        if (asked) launched = deps.session.relaunch(launched);
    }
}

/** What a run is of, as `runModel` settled it. */
interface Run {
    document: vscode.TextDocument;
    name: string;
    check: boolean;
    /** The libraries it loads, and their steps as they were when it started. */
    libraries: string[];
    steps: LibraryStep[];
    /** Where it runs, and what its libraries may import besides (`runPlace`). */
    cwd: string;
    pythonPath: string[];
}

/** What a launch asks the runner for besides its report. */
interface Asked {
    /** The run's dataflow, drawn. */
    draw: boolean;
    /** The run's events, when its release writes them. */
    stream: boolean;
    /** Several steps at a time, as the jobs setting says, when its release can. */
    jobs: boolean;
}

/**
 * Start the runner on a compiled model, wait for it, and show what its report says. What to ask of
 * the next launch, when the runner refused something this one asked for and is to be launched once
 * more without it.
 *
 * With `draw`, the runner draws the run's dataflow as well. A drawing needs Graphviz, and a
 * runner that cannot draw stops before any step runs, writing no report; so when a run asked to
 * draw ends that way, it is launched once more without the drawing, which costs nothing since
 * nothing ran, and the panel says why it has none.
 *
 * With `stream`, an execution by a runner that streams its events is followed as it goes: the
 * panel and Results show each element as soon as it is decided, until the report replaces what the
 * events said (jpipe-vscode ADR-VSC-0033). A check calls no step, so it has nothing to stream. A
 * runner that refuses the option is launched once more without it (`relaunchWithout`).
 *
 * With `jobs`, an execution by a runner that can runs as many steps at a time as the jobs setting
 * says (`jobsArguments`); a runner that refuses the option is launched once more without it.
 */
async function launch(
    deps: RunDeps, token: number, run: Run, files: RunFiles, asked: Asked, attempt: number
): Promise<Asked | undefined> {
    const { document, name, check, cwd } = run;
    const { draw } = asked;
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    // What the rows of Results open, as soon as there are rows: from the run's events, or its
    // report, whose paths are relative to where the runner ran.
    deps.session.update(token, { cwd, steps: run.steps });
    const eventsFor = (release: string | undefined): string | undefined =>
        asked.stream && !check && streamsEvents(release) ? files.events(attempt).fsPath : undefined;
    const jobsFor = (release: string | undefined): boolean => asked.jobs && runsJobs(release, check);
    const argsFor = (release: string | undefined): string[] => [
        ...(jobsFor(release) ? jobsOption(deps, folder) : []),
        ...withReport(
            runnerArguments(run.libraries, files.compiled.fsPath, run.pythonPath), files.report.fsPath, check,
            draw ? { path: files.dataflow.fsPath, flag: flagFor(deps, release) } : undefined,
            eventsFor(release))
    ];
    // What the settings' relative paths start from, as `runPlace` has it.
    const base = folder?.uri.fsPath ?? path.dirname(document.uri.fsPath);
    const invocation = await chooseInvocation(deps, token, { folder, base, cwd, askRelease: draw || !check }, argsFor);
    if (!invocation) return undefined;
    // Said for as long as the run is on show, so that it is never taken for a run of a release.
    deps.session.update(token, { development: invocation.development ?? null });
    const events = eventsFor(invocation.release);
    const jobs = jobsFor(invocation.release);
    if (events) {
        // What names an element still running or waiting, before its event carries its label.
        deps.session.update(token, { labels: compiledLabels(await readFileText(files.compiled) ?? '') });
    }
    // Compiling, finding the environment and preparing to follow take time, in which another run
    // may have started, or this one been stopped: a run no longer on show is never launched, where
    // no ■ could reach it. Nothing is awaited from here until its task starts.
    if (!deps.session.isCurrent(token)) {
        deps.logger.info(`${name}: not launched, a newer run has taken its place`);
        return undefined;
    }
    if (deps.session.stopped(token)) {
        deps.session.endWith(token, 'stopped', { text: `${name} was stopped before it started.`, action: null });
        return undefined;
    }
    deps.logger.info(`${underWay(name, check)} with ${invocation.program} ${invocation.args.join(' ')} (in ${cwd})`);

    const task = runTask(run, folder, cwd, invocation);
    const showOutput = (): void => terminalOf(task)?.show();
    const follower = events ? follow(deps, token, task.name, events) : undefined;
    let exitCode: number | undefined;
    try {
        exitCode = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: underWay(name, check) },
            () => executed(task, execution => deps.session.attach(token, execution, showOutput)));
    } catch (err: unknown) {
        deps.session.endWith(token, 'blocked', { text: `Could not start jpipe-runner: ${messageOf(err)}`, action: null });
        return undefined;
    } finally {
        // What the runner wrote last is read before the report: the two then agree.
        await follower?.stop();
    }

    const read = await readReport(files.report);
    const ended: Ended = { taskName: task.name, exitCode, release: invocation.release };
    if ('problem' in read) return endedWithoutReport(deps, token, run, { draw, stream: events !== undefined, jobs }, ended, read.problem);
    await showReport(deps, token, run, files, ended, read.report);
    return undefined;
}

/**
 * Follow the events launch `token` writes to `file`, into what the session shows of it; and show
 * the drawing the runner announces before the first step, as soon as it does.
 */
function follow(deps: RunDeps, token: number, taskName: string, file: string): EventFollower {
    deps.logger.debug(`${taskName}: following the run's events in ${file}`);
    // A drawing still being read when this launch ends is not shown. Its token cannot say so: until
    // its report is shown, or the run launched again, the launch that has ended is still the latest.
    let following = true;
    const follower = followEvents(file, {
        onProgress: progress => deps.session.update(token, { progress }),
        onDrawn: drawing => void showPreview(deps, token, taskName, drawing, () => following).catch((err: unknown) =>
            deps.logger.debug(`${taskName}: the drawing made before the first step could not be shown: ${messageOf(err)}`)),
        onProblem: problem => deps.logger.warn(`${taskName}: ${problem}, so the run is shown when it ends`)
    });
    return {
        async stop(): Promise<void> {
            await follower.stop();
            following = false;
        }
    };
}

/**
 * Show the drawing the runner made of launch `token` before its first step, which the page colours
 * as its elements are decided (jpipe-runner ADR-0032, jpipe-vscode ADR-VSC-0033). The runner
 * deletes it once the run has ended, so it is read at once; one already gone, or read once the
 * launch is no longer `followed`, is left to the drawing the run ends with.
 */
async function showPreview(
    deps: RunDeps, token: number, taskName: string, file: string, followed: () => boolean
): Promise<void> {
    const svg = await readFileText(vscode.Uri.file(file));
    if (svg === null) {
        deps.logger.debug(`${taskName}: the drawing made before the first step was gone before it was read`);
        return;
    }
    if (followed() && deps.session.running) deps.session.update(token, { drawing: { kind: 'live', svg } });
}

/** The jobs setting as last noted in the log, so that what is said about it is said once. */
let notedJobs: string | undefined;

/**
 * The `--jobs` option for a run in `folder`, from the jobs setting (`jobsArguments`). A setting that
 * is not `auto` or a whole number runs as `auto`, and one above the CPUs this editor may use is
 * lowered to them; either is said in the log, once.
 */
function jobsOption(deps: RunDeps, folder: vscode.WorkspaceFolder | undefined): string[] {
    const setting = vscode.workspace.getConfiguration('jpipe', folder?.uri).get<unknown>(JOBS_SETTING, 'auto');
    const { jobs, invalid } = readJobs(setting);
    const cores = os.availableParallelism();
    const { args, loweredFrom } = jobsArguments(jobs, cores);
    let note: string | undefined;
    if (invalid) {
        note = `The jobs setting, ${JSON.stringify(setting)}, is neither "auto" nor a whole number of at least 1: runs use "auto"`;
    } else if (loweredFrom !== undefined) {
        note = `The jobs setting asks for ${loweredFrom} steps at a time, and this computer has ${cores} CPUs for them: runs use ${cores}`;
    }
    if (note !== undefined && note !== notedJobs) deps.logger.warn(note);
    notedJobs = note;
    return args;
}

/** The option that draws the dataflow, for the runner release that will run (`dataflowFlag`). */
function flagFor(deps: RunDeps, release: string | undefined): DataflowFlag {
    const flag = dataflowFlag(release);
    deps.logger.debug(`jpipe-runner ${release ?? '(release unknown)'} draws the dataflow with ${flag}`);
    return flag;
}

/** How a run's task ended, for what is said about it. */
interface Ended {
    taskName: string;
    exitCode: number | undefined;
    /** The runner release it ran, as it reported it. */
    release: string | undefined;
}

/** The task a run is launched as: a build-like action with a terminal of its own, kept in the background. */
function runTask(
    run: Run,
    folder: vscode.WorkspaceFolder | undefined,
    cwd: string,
    invocation: Command & { env?: Record<string, string> }
): vscode.Task {
    const { program, args, env } = invocation;
    const task = new vscode.Task(
        { type: RUN_TASK_TYPE, model: run.name },
        folder ?? vscode.TaskScope.Workspace,
        `${run.check ? 'Check' : 'Run'} ${run.name}`,
        'jPipe',
        new vscode.ProcessExecution(program, args, { cwd, ...(env ? { env } : {}) })
    );
    task.presentationOptions = {
        reveal: vscode.TaskRevealKind.Never,
        panel: vscode.TaskPanelKind.Dedicated,
        clear: true,
        showReuseMessage: false
    };
    return task;
}

/**
 * Say why a launch ended without a report: a usage error, a file that could not be read, a runner
 * that did not start — or one that refused what it was asked for besides its report, which is
 * launched once more without it: a drawing it could not make, or an option it does not know. What
 * to ask of that launch, in that last case.
 */
function endedWithoutReport(
    deps: RunDeps, token: number, run: Run, asked: Asked, ended: Ended, problem: string
): Asked | undefined {
    const { name, check } = run;
    deps.logger.warn(`${ended.taskName} ended with exit code ${ended.exitCode ?? '(none)'}: ${problem}`);
    // A run another has taken the place of says nothing more: no second launch, no terminal
    // brought over the one the panel now speaks for.
    if (!deps.session.isCurrent(token)) return undefined;
    if (deps.session.stopped(token)) {
        deps.session.endWith(token, 'stopped', { text: `${name} was stopped.`, action: { label: 'Show Output', id: 'showOutput' } });
        return undefined;
    }
    // An option is put down for a usage error only when the build may not know it.
    const without = relaunchWithout(ended.exitCode, {
        drew: asked.draw,
        streamed: asked.stream && runnerMayLack(ended.release, 'events'),
        jobs: asked.jobs && runnerMayLack(ended.release, 'jobs')
    });
    if (without === 'drawing') {
        deps.logger.warn(`${ended.taskName}: launched again without the drawing, which may need Graphviz`);
        return { ...asked, draw: false };
    }
    if (without === 'jobs') {
        deps.logger.warn(`${ended.taskName}: launched again without --jobs, which this jpipe-runner build may not know`);
        return { ...asked, jobs: false };
    }
    if (without === 'events') {
        deps.logger.warn(`${ended.taskName}: launched again without --events, which this jpipe-runner build may not know`);
        return { ...asked, stream: false };
    }
    deps.session.showOutput();
    deps.session.endWith(token, 'blocked', {
        text: `${name} was not ${check ? 'checked' : 'run'}: ${problem}. What jpipe-runner printed is in the terminal.`,
        action: { label: 'Show Output', id: 'showOutput' }
    });
    return undefined;
}

/**
 * Show a run's report and its drawing, unless a newer run has taken its place. The session holds
 * them, and the panel and Results both show what it holds (ADR-VSC-0031).
 */
async function showReport(deps: RunDeps, token: number, run: Run, files: RunFiles, ended: Ended, report: RunReport): Promise<void> {
    const { name, check } = run;
    deps.logger.info(`${ended.taskName}: ${verdictSentence(report, name, check)}`);
    if (!deps.session.isCurrent(token)) {
        deps.logger.info(`${ended.taskName}: not shown, a newer run has taken its place`);
        return;
    }
    // The SVG the runner drew, when its report says it drew one.
    const dataflow = report.dataflow === null ? null : await readFileText(files.dataflow);
    // A newer run may have started while the drawing was read: then this one is not shown.
    deps.session.finish(token, report, dataflow);
}

/** The text of `file`, or null if it cannot be read. */
async function readFileText(file: vscode.Uri): Promise<string | null> {
    try {
        return new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(file));
    } catch {
        return null;
    }
}

/**
 * Run or check again the justification the run panel shows: the panel's ▶ and ✓. It is looked up
 * among the workspace's models, by name in its document, since it may have been renamed or removed
 * since; the panel says so then.
 */
export async function runShownAgain(deps: RunDeps, check: boolean): Promise<void> {
    const shown = deps.session.run;
    if (!shown) return;
    const model = await modelNamed(deps, shown.name, shown.uri);
    if (!model) {
        deps.session.say({
            text: `${shown.name} is no longer in ${vscode.workspace.asRelativePath(vscode.Uri.parse(shown.uri))}: run a justification from its editor or the Models view.`,
            action: null
        });
        return;
    }
    await runModel(deps, model, check);
}

/**
 * Run or check the model selected in the Models view: the shortcut on a checked library's ▶ menu.
 * A library is run through a justification, so with none selected the answer is to select one.
 */
export async function runSelectedModel(deps: RunDeps, check: boolean): Promise<void> {
    const model = deps.models.currentModel;
    if (model) return runModel(deps, model, check);
    const show = 'Show Models';
    const answer = await vscode.window.showInformationMessage(
        `Select a justification in the jPipe Models view first: it is what the libraries are ${check ? 'checked against' : 'run for'}.`, show);
    if (answer === show) await vscode.commands.executeCommand(`${MODELS_VIEW_ID}.focus`);
}

/**
 * Run `task`, and give its exit code once it has ended: `undefined` if its process never started.
 *
 * The end is listened for before the task starts, because a task that fails at once, a missing
 * program say, can end before `executeTask` resolves. Every end is therefore noted until then,
 * and the one waited for is that of the very execution `executeTask` resolves to: another task
 * of the same name, a run of a model so named in another folder, is not this one.
 */
function executed(task: vscode.Task, started: (execution: vscode.TaskExecution) => void): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
        const exitCodes = new Map<vscode.TaskExecution, number | undefined>();
        const ended = new Set<vscode.TaskExecution>();
        let execution: vscode.TaskExecution | undefined;
        const done = (settle: () => void): void => {
            for (const listener of listeners) listener.dispose();
            settle();
        };
        const settleIfEnded = (): void => {
            if (!execution || !ended.has(execution)) return;
            const exitCode = exitCodes.get(execution);
            done(() => resolve(exitCode));
        };
        const listeners = [
            vscode.tasks.onDidEndTaskProcess(e => exitCodes.set(e.execution, e.exitCode)),
            // Fires after the process's own event, and alone when there was no process.
            vscode.tasks.onDidEndTask(e => {
                ended.add(e.execution);
                settleIfEnded();
            })
        ];
        vscode.tasks.executeTask(task).then(
            begun => {
                execution = begun;
                started(begun);
                settleIfEnded();
            },
            (err: unknown) => done(() => reject(err)));
    });
}

/**
 * The terminal a task ran in. VS Code names it after the task, behind a prefix of its own, so the
 * name is matched whole: `Run release` is not the terminal of `Run release2`.
 */
function terminalOf(task: vscode.Task): vscode.Terminal | undefined {
    return vscode.window.terminals.find(({ name }) =>
        name.endsWith(task.name) && !/\w/.test(name.charAt(name.length - task.name.length - 1)));
}

async function readReport(file: vscode.Uri): Promise<ReturnType<typeof parseReport>> {
    const content = await readFileText(file);
    return content === null ? { problem: 'jpipe-runner wrote no report' } : parseReport(content);
}

/**
 * How to start the runner (jpipe-vscode ADR-VSC-0026). In `command` mode, the program the user
 * named. Otherwise the workspace's own Python environment, as `python -m jpipe_runner` with that
 * environment activated — the one the editor is pointed at too; when the workspace has none that
 * can run step libraries, the fix is offered, and the run goes ahead only once it has one.
 */
async function chooseInvocation(
    deps: RunDeps,
    token: number,
    where: { folder: vscode.WorkspaceFolder | undefined; base: string; cwd: string; askRelease: boolean },
    argsFor: (release: string | undefined) => string[]
): Promise<(Command & { env?: Record<string, string>; release: string | undefined; development?: string }) | undefined> {
    const { folder, base, cwd, askRelease } = where;
    // The option that draws, and whether the run's events can be asked for, depend on the release
    // of the very runner that will run. So it is asked of that runner, now — the last environment
    // check may predate an upgrade — with the environment and the folder the run will have, so
    // that the same program answers. A check that does not draw needs neither.
    const releaseOf = async (ask: () => Promise<string | undefined>): Promise<string | undefined> =>
        askRelease ? ask() : undefined;
    const status = await deps.environment.forRun();
    if (status.kind === 'external') {
        const configured = vscode.workspace.getConfiguration('jpipe', folder?.uri).get<string>(RUNNER_COMMAND_SETTING, '') ?? '';
        // A program written as a relative path is the workspace folder's, or the model's own folder's
        // outside a workspace, wherever the run starts.
        const program = resolveRunner(configured, os.homedir(), base);
        // The run inherits the editor's environment: it is the user's program, run as they set it.
        const release = await releaseOf(() => deps.environment.releaseOf({ program, args: ['--version'] }, { cwd }));
        return { program, args: argsFor(release), release };
    }
    const python = runnablePython(status);
    if (!python) {
        // Said in the panel, with the fix on its button; the run is started again once it is done.
        const fix = fixLabel(status);
        const notice: Notice = {
            text: statusMessage(status) ?? 'This workspace\'s Python environment cannot run step libraries.',
            action: fix ? { label: fix, id: 'fixEnvironment' } : null
        };
        deps.session.endWith(token, 'blocked', notice);
        return undefined;
    }
    const env = deps.environment.runEnv(python);
    const release = await releaseOf(() => deps.environment.runnerReleaseNow(python, { cwd, env }));
    const development = deps.environment.developmentLabel;
    return { ...moduleInvocation(python, argsFor(release)), env: env as Record<string, string>, release, ...(development ? { development } : {}) };
}

/** The document and model to run, or `undefined` after saying why there is none. */
async function resolveSubject(
    deps: RunDeps,
    target: Model | undefined
): Promise<{ document: vscode.TextDocument; name: string; kind: Model['kind'] | undefined } | undefined> {
    if (target) {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(target.uri));
        return { document, name: target.name, kind: target.kind };
    }
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.languageId !== 'jpipe') {
        void vscode.window.showWarningMessage('Open a jPipe model, or pick one in the Models view, to run it.');
        return undefined;
    }
    const unsaved = unsavedReason(editor.document.uri);
    if (unsaved) {
        void vscode.window.showWarningMessage(unsaved);
        return undefined;
    }
    let name: string;
    try {
        name = findDiagramName(editor.document.getText(), editor.selection.active.line);
    } catch {
        void vscode.window.showWarningMessage('Put the cursor in the justification to run.');
        return undefined;
    }
    const kind = (await modelNamed(deps, name, editor.document.uri.toString()))?.kind;
    return { document: editor.document, name, kind };
}

/** The workspace's model named `name` in the document at `uri`, as the server has it now. */
async function modelNamed(deps: RunDeps, name: string, uri: string): Promise<Model | undefined> {
    return (await deps.models.freshModels()).find(m => m.name === name && sameFile(m.uri, uri));
}

/** How many runs this window has started: what tells one run's folder from another's. */
let runs = 0;

/**
 * A folder of its own for one run, in the extension's storage for this workspace: where the
 * compiler writes the model and the runner its report. Each run has its own, so two runs under
 * way at once, a run and a check of one model say, or two models of one name, never read or
 * replace each other's files, and a report found there can only be this run's. It is removed
 * once the run has been read.
 */
async function runFolder(context: vscode.ExtensionContext): Promise<vscode.Uri> {
    const folder = vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'runs', `${Date.now()}-${runs++}`);
    await vscode.workspace.fs.createDirectory(folder);
    return folder;
}

/**
 * Remove a run's folder, if it is there: nothing depends on its going. What is left behind if it
 * cannot be is a few small files in the extension's storage.
 */
async function discard(folder: vscode.Uri): Promise<void> {
    try {
        await vscode.workspace.fs.delete(folder, { recursive: true });
    } catch {
        // There was none, or it cannot go: nothing to do about either.
    }
}
