# ADR-VSC-0037: A run starts in the workspace folder and imports nothing of the project, unless settings say otherwise

**Date:** 2026-12-06
**Status:** Accepted

## Context

A run is launched as a task (ADR-VSC-0029): the runner, one `-l` per checked library, the compiled
model, in the workspace folder. That is enough for a library that imports only jpipe-runner, the
standard library and what is installed in the environment, and that opens files by paths written
from the workspace folder: what New Library… and Scaffold Step Library write.

jpipe-runner makes nothing else importable, by design: not the working directory, not a library's
own folder (its `docs/cli.md`). A module of the project is found only through `-p DIR`. And the
runner runs where it is started: a path a library opens itself, at import or in a step, starts
there. Only what a step declares with `observes` is relative to the library, from 4.1
(jpipe-runner ADR-0028); 4.0 read that from where it ran too.

A project whose libraries grew past one file meets both. Its libraries share a package
(`from steps.lib import …`), and its `Makefile` runs the runner from the folder that holds the
argument, with `-p .`. On the command line it runs; in the editor every library fails to import,
with `I02E` and a fix that speaks of the environment, which is not at fault.

## Decision

- **Two settings, in jPipe › Runner › General** (ADR-VSC-0028), after the libraries: with them,
  what a run loads and where.
  - **`jpipe.runner.pythonPath`**, a list of folders, empty by default: each is passed as `-p`.
  - **`jpipe.runner.workingDirectory`**, a folder, empty by default: the workspace folder.
- **Both are written relative to the workspace folder**, or absolute, `~` expanded
  (`settingDirectory` in `runner/runner-invocation.ts`), as the libraries setting is. A python
  path entry is not relative to the working directory, though `-p` is on the command line: an
  entry then names the same folder whatever the other setting says. The runner is given absolute
  paths.
- **Both are checked before the model is compiled** (`runPlace` in `runner/run-model.ts`). A
  folder that is not there stops the run in the Run panel, naming the setting and the entry, with
  a button to the runner's settings; so does a working directory that is not text, or a python
  path that is not a list of texts. The runner
  would stop with exit 4, a line in a terminal and no report. A folder the python path names
  twice (`src`, `./src`) is passed once.
- **The defaults are the launch as it was**: no `-p`, the workspace folder.
- **The run's other uses of its folder follow the working directory**: the report's paths are
  relative to it, so it is what the rows of Results open from; the runner is asked its release
  there.
- **The workspace's interpreter is started with `-P`** (`moduleInvocation`): `python -m` would
  put the working directory first on `sys.path`, where a module of the project could stand in for
  the runner before it drops that entry itself. Python 3.11, the oldest that can run, has it.
- **A runner command written as a relative path stays the workspace folder's**, or the model's
  own folder's outside a workspace (`resolveRunner`):
  in command mode, `.venv/bin/jpipe-runner` names the same program wherever the run starts.
- **Setting either anew puts the run on show out of date** (ADR-VSC-0031), as a saved library
  does: they decide whether a library imports at all. The settings are per folder, so only those
  of the model on show count.
- **`-p` is asked of every runner**: it has been there since before 4.0.0, the oldest supported
  (ADR-VSC-0032).

## Alternatives considered

- **Add the workspace folder, or each library's folder, to the python path unasked.** It would make
  some projects run, by chance of their layout, and the same libraries then fail in CI, where the
  runner is given what the command says. The runner itself stopped making the working directory
  importable in 4.0. A module shadowing an installed one would also be imported with no setting
  to say why.
- **Guess from the project**: the `Makefile`'s directory, the nearest folder with an `__init__.py`.
  A guess that is wrong fails as the launch does today, with nothing to correct.
- **One setting, the working directory, also put on the python path.** The two are different
  questions: a library may import from `src/` and run from the root.
- **Python path entries relative to the working directory**, as on the command line. Changing the
  working directory would then silently change what every entry names.
- **Leave it to command mode**, a script that wraps the runner. It gives up the workspace's
  environment and its set-up (ADR-VSC-0026) for a need most grown projects have.

## Consequences

- **A project laid out for the command line runs in the editor**, once its two settings say what
  its `Makefile` says. They are workspace settings, so they are committed with it.
- **The editor does not know the python path.** Pylance resolves imports from its own setting,
  which is the user's to set: a library that runs may still be underlined.
- **A run that fails to import a module of the project still says so in the runner's words**, whose
  fix names the python path; the setting's description says where it is set.
- **No automated test covers the launch itself** (ADR-VSC-0004): what is tested is how the settings
  are read and what arguments they give.
