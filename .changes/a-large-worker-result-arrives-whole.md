bump: patch

A worker result or a run receipt larger than 64 KB arrives whole. The Claude worker and `agx worker run` ended their process before a pipe had taken the rest, so the JSON was cut and the report counted as malformed.
