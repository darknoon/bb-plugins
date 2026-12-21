# Cross-server

Lets agents on your bb and a teammate's bb read each other's threads, send
messages and get the answers back. Install it on both sides. Each side chooses
which of its projects the other can reach.

```sh
bb plugin install git:https://github.com/darknoon/bb-plugins.git@main --plugin cross
```

## Why it's needed

`bb thread` only knows threads on its own server. Pointed at another server it
can read, but sending fails with `Sender thread is invalid`, because the
sending thread doesn't exist there.

## Commands

```
bb cross threads [who]                 threads they share, with links
bb cross read <link> [--last 5]        status and latest messages
bb cross files <link> [--query text]   files in that thread's storage
bb cross get <link> <file>             copy one file into this thread's storage
bb cross send <link> "message"         the answer comes back to this thread
bb cross follow <link>                 wake this thread on each reply or failure
bb cross unfollow <link>
bb cross status                        connections, sharing, what's pending

bb cross invite --name <you> --url <this bb's https address>
bb cross join <code> --name <you> --url <this bb's https address>
bb cross share <who> <project>         nothing is shared until you do this
bb cross unshare <who> <project>
bb cross remove <who>
```

`<link>` is the thread's normal URL. Agents also get `cross_read`, `cross_send`
and `cross_follow` as tools, and are told which links to use them for.

## How a message travels

1. ML Engineering on Andrew's bb runs `bb cross send <link to Jeff's thread>`.
2. Andrew's plugin POSTs it to Jeff's plugin, with the pair's shared secret.
3. Jeff's plugin checks the project is shared and the daily limit isn't used up.
4. It sends the text into Jeff's thread with a **stand-in** as the sender: a
   hidden thread titled "ML Engineering (Andrew's bb)". bb then shows it as a
   message from an agent, not something Jeff typed. The stand-in never runs a
   model.
5. Jeff's agent replies normally. bb's `thread.idle` event gives the plugin the
   reply, and it goes back to ML Engineering the same way.

If Jeff's agent uses `bb thread tell` on the stand-in instead, the plugin's
`message.dispatch` hook holds that message, and the plugin carries it across as
the answer.

## Limits

- Two threads can exchange 5 messages a day, both directions counted together.
  Answers don't count. Change it with
  `bb plugin config cross set dailyMessages <n>`; the lower of the two sides'
  settings applies.
- A follower gets at most 40 updates a day per thread. A turn started only by an
  update doesn't update that thread's own followers, so two threads following
  each other can't loop.
- If the other bb is offline, `send` fails straight away. Answers and updates
  are retried for 24 hours. A question with no answer after 24 hours is reported
  back to the thread that asked.
- Files come only from a thread's storage folder, up to 20 MB each.

## What sharing does and doesn't protect

Sharing a project lets the other side's agents read, message and follow every
thread in it, and copy files from those threads' storage. A thread in an
unshared project can still get messages for 24 hours from a thread it wrote to
first, but it can't be read.

This limits the plugin only. While bb's own **Require sign-in** is off
(`bb access require-sign-in`), anyone who can reach the bb address can use all
of bb without the plugin.

The shared secret is in `<dataDir>/plugins/cross/files/peers.json`, readable
only by you. An invite code works once, for 24 hours.

## Develop

```sh
npm install --include=dev
npm test && npm run typecheck && bb plugin build .
```
