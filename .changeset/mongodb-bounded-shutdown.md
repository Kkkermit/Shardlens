---
'@shardlens/discordjs': patch
---

With the `mongodb` option, `shutdown()` now returns within its `timeoutMs` even when MongoDB has stopped answering.
It used to wait for the in-bot collector to close, which with an unresponsive server took half a minute or more and
held up the bot's own shutdown. The collector finishes closing in the background.
