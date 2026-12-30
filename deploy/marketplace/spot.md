# Spot jobs and recovery

```powershell
scope run my-model --spot --wait
scope run my-model --spot-only --max-price 2
scope run my-model --no-spot
scope run my-model --batch --within 24h
scope usage --spot
```

`allowSpot` defaults to true. The default balanced mode considers price, expected runtime, cold start and observed interruption risk. Explicit spot mode prefers a configured spot pool. A spot-only job stays pending when no eligible pool has a fresh price. The usual provider, region, VRAM, card count, hourly cap and registry restrictions apply throughout recovery.

| Option | Default | Behavior |
| --- | --- | --- |
| `spotOnly` | false | Restricts placement to spot pools. |
| `onDemandFallback` | true | Allows an on-demand placement when spot capacity is exhausted. |
| `maxInterruptions` | 3 | Switches to on-demand on reaching this many preemptions. Reaching the limit ends a job that prohibits fallback. |
| `checkpointInterval` | 30 seconds | Sets the capture interval, from 5 to 3,600 seconds. Long jobs with elevated historical risk capture more frequently. |
| `withinSeconds` | 86,400 in batch mode | Sets the batch completion target, up to seven days. The scheduler reserves time for startup and execution and expires outstanding work at the deadline. |

## Make a model resumable

GPU memory and optimizer state must be serialized by the application. A compatible model writes a complete **gzip-compressed tar archive** into a temporary file under `/checkpoint`, then atomically renames it to `/checkpoint/latest.tar.gz`. The first entry must be a regular file named `progress.json`, at most 4 KiB, containing a number from 0 to 100 under the key `progress`. Include the step cursor, intermediate results and all state required by your model. Training jobs typically include optimizer, sampler and random-number-generator state. Keep external side effects idempotent across retries.

When `SCOPE_RESUME_FILE` is populated, read the archive at that path before continuing. `SCOPE_JOB_ID` remains stable across attempts. The sample workload demonstrates atomic publication and restoration. [Checkpointed job](../../examples/checkpointed-job/model.py)

Trusted launchers capture the latest complete publication every interval and once on a preemption warning. Each capture has a five-second budget and a 256 MiB compressed limit. A missed capture preserves the previous usable checkpoint. Actual transfer time depends on size and storage latency. A job interrupted before its first successful upload restarts from its original input. Ordinary model errors retain their failure status.

Archives live under `checkpoints/<organization>/<job>/<attempt>/checkpoint-<timestamp>.tar.gz` in the attempt's object store. The API keeps the newest three across all attempts, pruning asynchronously. Bucket versioning and soft-delete settings govern when superseded bytes are physically reclaimed. A replacement worker gets a signed HTTPS read URL for the latest archive in the previous store. Signed URLs and storage credentials stay in the trusted launcher.

## Configure pools

- **AWS** uses separate Batch queues for on-demand and Spot, both scaling to zero. The Phase 8 job definition uses the checkpoint-aware CUDA launcher. The host reads IMDSv2 Spot notices and exposes a read-only notice file to the launcher. Terraform grants the API checkpoint cleanup access. An array of Terraform executor configurations in `SCOPE_AWS_CONFIG_FILE` enables multiple regions. Each entry uses its own queue, S3 bucket, callbacks, Step Functions state machine and logging configuration.
- **GCP** requires a Spot Batch pool, a VM service account that can create objects under its GCS checkpoint prefix, and API access to list, sign reads and delete expired objects. The trusted host monitors the Compute Engine preemption metadata field.
- **Azure** requires an exclusively low-priority pool. Enable a managed identity on the compute nodes with Blob write access to the checkpoint prefix. The trusted host polls Scheduled Events and matches a Preempt event to its own VM. The API identity needs Blob list, read, write and delete access.
- **CoreWeave** requires a cluster supporting native Kubernetes sidecars, a Spot node selector, and an uploader image containing Python 3 and boto3 as well as sh, tar and curl. Supply S3 access to the trusted checkpoint container, for example with `checkpointCredentialsSecret` referencing a Kubernetes secret of AWS SDK environment variables. The model receives only a shared checkpoint volume. Pod eviction and disruption conditions drive recovery.

On confirmed interruption SCOPE records the attempt, meters its GPU time and requeues the same immutable deployment snapshot. It tries a different region of the same provider, then another provider, then remaining eligible spot capacity. A Spot allocation that times out is temporarily excluded. Submissions and remote object keys are unique per attempt. A cancelled job never enters failover. Continue running the API for scheduling, checkpoint retention, resource cleanup and settlement.

## Savings, reliability and scheduling

Refreshes sample regional spot tariffs every two minutes. SCOPE keeps thirty days of observed prices and groups completed and interrupted spot attempts by provider, GPU, region and UTC hour. Missing observations stay unknown. Batch scheduling uses the observed lower price quartile and sufficiently sampled lower-risk hours when the deadline leaves room. Capacity, application runtime and provider availability determine the actual completion time.

`scope jobs get <id>` returns attempt history, checkpoint references and final cost. Metering sums each attempt at its locked rate. The on-demand comparison applies each attempt's contemporaneous on-demand tariff to the same recorded GPU seconds, including the SCOPE fee on both sides. It excludes storage, network charges and differences in runtime from replay. Missing on-demand quotes produce a null comparison. `GET /v1/usage/spot` reports the organization's observed 30-day success rate, average interruptions and average comparable savings. An empty sample returns null metrics.

## Workspace-owned accounts

AWS connections recover on the same account and in its configured region. Update the customer Terraform stack and rebuild its launcher to enable checkpoint recovery on long-queued jobs. An older stack can still run on-demand jobs. Recovery keeps the original approved deployment image, GPU count, budget and price limits. If the model publishes a checkpoint, the next attempt restores it. With no saved checkpoint the model restarts. Each attempt contributes its measured GPU time to the job's cost.

After the interruption limit, an eligible on-demand pool can take over when fallback is enabled. A Spot-only job stops at its interruption limit. While capacity is temporarily unavailable the job displays the reason and can be cancelled. Paired Google Cloud, Azure, CoreWeave and Lambda runners currently offer on-demand execution.
