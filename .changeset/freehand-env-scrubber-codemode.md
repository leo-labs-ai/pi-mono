---
"@leo-labs-ai/pi-coding-agent": minor
---

Add additive `shellEnvironmentPolicy` env-scrubber seam (`filterShellEnv`) for local bash/PowerShell tool execution, and fix parallel `codemode` `store()` write ordering so sibling scripts flush entries in assistant tool-call order on `message_end`.
