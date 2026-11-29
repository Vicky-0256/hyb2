# HYB2 Desktop task runner prototype

`runner.py` is a dependency-free prototype of the early desktop task contract.
It accepts an argument array, never invokes a shell,
streams stdout/stderr as JSON events, and can terminate the complete child
process group.

Run a command:

```bash
python3 desktop/task-runner/runner.py -- python3 -c "print('hello')"
```

Run tests:

```bash
python3 -m unittest discover -s desktop/task-runner -p 'test_*.py'
```

The original P3 plan proposed integrating this prototype with a desktop
scheduler. The current application instead schedules tasks in
[`desktop/app/core/tasks.go`](../app/core/tasks.go), which launches the Python
bridge and owns task status, cancellation and result registration; see
[Task lifecycle IPC](../runtime/README.md#task-lifecycle-ipc).

The prototype is retained separately. Its event contract remains `started`,
`log`, `completed`, `failed`, and `cancelled`, each with a `taskId`; terminal
events contain `exitCode`.
