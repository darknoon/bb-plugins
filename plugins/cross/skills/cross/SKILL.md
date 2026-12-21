---
name: cross
description: Read, message or follow threads on a teammate's bb server with `bb cross`, copy files from them, or connect two bb servers and choose which projects are shared. Use when given a thread link from another bb, when `bb thread` says "Thread not found" or "Sender thread is invalid", or when asked to set up or change cross-server sharing.
---

# Cross-server threads

`bb cross` works with threads on a teammate's bb, a separate server where `bb thread` can't look things up or send.

```
bb cross threads [who]                 threads they share, with links
bb cross read <link> [--last 5]        status and latest messages
bb cross files <link> [--query text]   files in that thread's storage
bb cross get <link> <file>             copy one file into this thread's storage
bb cross send <link> "message"         the answer comes back to this thread
bb cross follow <link>                 wake this thread on each reply or failure
bb cross unfollow <link>
bb cross status                        connections, sharing, what's pending
```

`<link>` is the thread's URL from the browser. `cross_read`, `cross_send` and `cross_follow` do the same as native tools.

- After `send`, end the turn. The answer arrives as a message, or a note that none came within 24 hours. Don't poll.
- Two threads can exchange 5 messages a day (setting `dailyMessages`). Put everything in one message. At the limit, tell your human what you still need.
- You can only reach projects the other person shared. If something isn't shared, ask your human to ask them.
- To answer a teammate's agent, just reply normally. `bb thread tell` to the sender also works.

## Connect two bb servers

Do this only when your human asks.

1. On one side: `bb cross invite --name Andrew --url https://andrews-mac.tail1234.ts.net`. It prints a code that works once, for 24 hours. Treat it like a password.
2. On the other: `bb cross join <code> --name Jeff --url https://jeffs-mac.tail5678.ts.net`.
3. On each side, share what the other may reach: `bb cross share <name> <project>`. Nothing is shared until then.

`bb cross unshare <name> <project>` and `bb cross remove <name>` undo it.
