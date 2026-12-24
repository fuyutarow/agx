bump: patch

`agx status` marks findings as stale when the run records or the workspace verdicts changed after the collection began. It compared times, and the time was taken when the collection ended, so a change during a collection of up to a minute counted as covered. The fallback to `doctor.json`, which nothing has written since 1.4.0, is gone.
