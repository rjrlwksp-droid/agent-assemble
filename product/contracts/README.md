# Product contracts

All contracts use JSON Schema Draft 2020-12. Model and provider values are open strings so selection can evolve without changing the contract.

| Public ID | Required fields |
| --- | --- |
| `ProviderStatus` | `provider`, `availability`, `recommendedModels` |
| `JobBrief` | `goal`, `inputs`, `expectedOutputs`, `successCriteria`, `exclusions`, `pmSelection`, `providerStatuses`, `estimate` |
| `JobState` | `jobId`, `status`, `updatedAt` |
| `RiskAction` | `actionDescription`, `impact`, `worstCase`, `avoidance`, `externalTransfer`, `costImpact`, `approval` |
| `Evidence` | `kind`, `summary`, `capturedAt` |
| `FinalReport` | `outcome`, `actuallyWorks`, `unresolvedIssues`, `evidence`, `requiredImprovements`, `optionalImprovements`, `originalEstimate`, `actualUsage` |

## Flow example

`JobBrief` selects an open provider/model/effort value and records available provider recommendations. A `JobState` then tracks the job. Before an action with meaningful impact, record a `RiskAction`, including its transfer destination and approval state. On completion, a `FinalReport` compares the original estimate with actual use and cites `Evidence`; an `outcome` of `completed` requires at least one evidence item.

```json
{
  "jobBrief": {
    "goal": "Produce a verified output",
    "inputs": ["request"],
    "expectedOutputs": ["result"],
    "successCriteria": ["verification succeeds"],
    "exclusions": ["external publication"],
    "pmSelection": { "provider": "provider-a", "model": "model-a", "effort": "high" },
    "providerStatuses": [{
      "provider": "provider-a",
      "availability": "available",
      "recommendedModels": [{
        "model": "model-a", "tier": "quality", "availability": "available",
        "observedTaskCost": { "tokens": 1200, "minutes": 3 }, "rationale": "Best observed fit"
      }]
    }],
    "estimate": { "tokens": 1500, "minutes": 5, "confidence": 0.8 }
  },
  "jobState": { "jobId": "job-1", "status": "completed", "updatedAt": "2026-08-26T09:00:00Z" },
  "riskAction": {
    "actionDescription": "Send the result to the requested destination", "impact": "Data leaves this workspace",
    "worstCase": "The destination retains the data", "avoidance": "Obtain approval first",
    "externalTransfer": { "occurs": true, "destination": "requested service", "dataCategories": ["result"] },
    "costImpact": "No additional charge expected", "approval": "approved"
  },
  "finalReport": {
    "outcome": "completed", "actuallyWorks": true, "unresolvedIssues": [],
    "evidence": [{ "kind": "test", "summary": "Verification passed", "capturedAt": "2026-08-26T09:05:00Z", "command": "run verification", "output": "all checks passed", "passed": true }],
    "requiredImprovements": [], "optionalImprovements": [],
    "originalEstimate": { "tokens": 1500, "minutes": 5, "confidence": 0.8 },
    "actualUsage": { "tokens": 1300, "minutes": 4, "accuracy": "reported" }
  }
}
```
