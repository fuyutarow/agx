bump: patch

`agx worker run` ends with outcome `timeout` when the ticket's time box runs out just before the worker starts. It crashed with an `AbortError` and left the run without an end.
