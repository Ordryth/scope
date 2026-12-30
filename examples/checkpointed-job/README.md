# Checkpointed sum

This CPU-compatible container shows how a SCOPE job reads JSON input, writes progress, and produces a downloadable result. The deployment manifest requests an A10G for cloud execution. The example itself uses Python’s standard library.

From the repository root, run it locally with Docker.

```sh
docker build -t scope-checkpointed-sum:dev examples/checkpointed-job
docker run --rm -e 'SCOPE_JOB_INPUT={"steps":3,"secondsPerStep":0}' -v scope-example-output:/output scope-checkpointed-sum:dev
docker run --rm -v scope-example-output:/output --entrypoint cat scope-checkpointed-sum:dev /output/result.json
```

The result is `{"steps": 3, "sum": 6}`. The workload atomically replaces `latest.tar.gz` under `SCOPE_CHECKPOINT_DIR` after each step and resumes from `SCOPE_RESUME_FILE` when the worker supplies one.

To submit this image through the API, follow the [local job walkthrough](../../docs/local-development.md#submit-a-first-job). The [spot execution guide](../../deploy/marketplace/spot.md) describes checkpoint storage and recovery.
