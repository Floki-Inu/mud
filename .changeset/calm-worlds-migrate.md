---
"@latticexyz/cli": patch
---

Add selector System-ID reconciliation for existing Worlds. Deployments now update only the `FunctionSelectors.systemId` field when the configured and registered System function selectors match exactly, and reject ambiguous routing conflicts before writing. The deployer must have Store access to the `FunctionSelectors` table; otherwise deployment stops with one-time grant instructions.
