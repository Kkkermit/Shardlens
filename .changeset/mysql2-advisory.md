---
'@shardlens/collector': patch
---

Use `mysql2` 3.25 for the MySQL and MariaDB event sink. Earlier versions could let a value break out of its quotes on a
server running in the `NO_BACKSLASH_ESCAPES` SQL mode. Versions from 3.26 are left out for now: they refuse a password
login to MySQL 8 over a connection without TLS, which would stop sinks that work today.
