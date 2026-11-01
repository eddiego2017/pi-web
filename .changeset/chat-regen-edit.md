---
"@jmfederico/pi-web": patch
---

Add chat controls to edit persisted user, assistant, and thinking content in place, including outline edit buttons on individual assistant parts and support when assistant output is split from technical events. Temporarily disable response regeneration and remove its chat action because Pi 1.4 has no public continuation API that preserves the original user entry and the complete extension lifecycle. Legacy regeneration requests continue to reject without changing history; sending prompts and editing messages remain available.
