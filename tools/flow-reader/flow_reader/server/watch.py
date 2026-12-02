"""Coalesce saved-source changes without changing service ownership."""
from flow_reader.compiler.inputs import source_signature


def watch(state, stopped, compile_document=None):
    if compile_document is None:
        compile_document = state.compile
    previous = state.watch_stamp
    wait_for_watch = getattr(state, "wait_for_watch", None)
    while True:
        fast = wait_for_watch(stopped, 1) if callable(wait_for_watch) else False
        if not callable(wait_for_watch) and stopped.wait(1):
            return
        if stopped.is_set() or getattr(state, "closed", False):
            return
        current = source_signature(state.project, state.dependencies)
        if current == state.watch_stamp:
            previous = current
            continue
        if current == previous:
            continue
        # Coalesce external saves; internal verified highlight writes wake fast.
        if not fast:
            if stopped.wait(.5):
                return
            stable = source_signature(state.project, state.dependencies)
            if stable != current:
                continue
        else:
            stable = current
        compile_document()
        previous = state.watch_stamp or stable
