# Example: notary

The operator looks at what the applicant reported about themselves and approves or rejects:
`bun run cli applications`, `show <id>`, `approve <id>`.

Claims in the passport: the reported ones, the kind mark (`human` / `organization`) and those derived
from the date of birth — `age_over_18`, `age_over_21`. Then the date of birth need not be shown
for an age check.

```
bun examples/notary/service.ts --data data/notary --port 7200
```
