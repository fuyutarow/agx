bump: patch

On macOS, `agx worker check` reports a stale git ref lock that no process holds. It took every such lock for held, because it compared the signal of a finished `lsof` with the wrong empty value. Linux was not affected.
