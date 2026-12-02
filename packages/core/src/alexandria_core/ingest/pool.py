import contextvars
from concurrent.futures import ThreadPoolExecutor

# independent llm/embed calls of one ingest overlap here; the worker runs one
# ingest at a time, so a handful of threads is enough
_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="ingest-llm")


def bg(fn, *args, **kwargs):
    # copy_context keeps the telemetry contextvars (current execution) in the thread
    return _POOL.submit(contextvars.copy_context().run, fn, *args, **kwargs)
