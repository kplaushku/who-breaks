# 4. Write the usage file during the tests

## Context

Test runners spread tests over processes or threads. `node --test` gives each file its own process. Vitest ends its
threads with `terminate()`, and Jest kills workers that do not stop by themselves, so exit handlers may never run. If two
of them write the same file, one overwrites the other. What gets lost in either way is a read, and a missing read is a
missed break.

## Decision

Each new fact is written at once: take a lock, read the file, merge, write, release. Merging gives the same result in any
order and however often it is repeated, and the file is sorted, so the outcome does not depend on how the runner spread
the tests.

## Consequences

- About a millisecond for each new fact. The three consumers of the bench leave 108 facts in 20 calls and take 0.1 s
  longer while they are recorded, on an Apple M5.
- Facts only accumulate. The file has to be deleted before a full run to forget what the code no longer reads, usually
  in the test script. Forgetting to do so causes false alarms.
- A process that is killed while it holds the lock leaves it behind. The next one gives up after ten seconds and says
  which directory to delete.

## Alternatives considered

- Writing when the process exits. If the exit handler does not run, nothing tells that facts were lost.
- One file per process, merged later. It needs a second command that people can forget, and file names that differ from
  run to run.
