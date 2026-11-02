---
"@jmfederico/pi-web": patch
---

Fix shared tabs getting stuck after a session daemon restart. Pending tab changes rebase onto the restarted daemon without restoring previously committed tabs. Update the daemon and reload browser clients together to use the restart-safe tab synchronization protocol.
