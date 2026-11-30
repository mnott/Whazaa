# Kept tests

Tests are governed: a test file stays only with evidence. (a) a real product bug it guarded (fixing commit), (b) it pins a security guard or destructive-operation block, (c) it pins an external contract other software depends on. One-time tests are discarded after use. Add a file here with its evidence or do not commit it.

| File | Class | Evidence |
| --- | --- | --- |
| src/watcher/contacts.test.ts | a | regression: unresolvable recipient names must throw, not fabricate a JID |
| src/watcher/transcribe-mirror.test.ts | a | on-demand transcribe_last must honour mirror=false: private read of a 1:1 voice note must never post the transcript back into the chat (regression guard for the mirror flag) |
