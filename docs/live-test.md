# Live AWS and RunPod session test

Run only after the paying account owner approves the test and maximum budget. Use a test workspace, an available low-cost GPU that can run the check, and the shortest practical runtime. Record the release, provider region, hourly quote, maximum runtime, and estimate before starting.

1. In SCOPE, connect the AWS account through CloudFormation or verify a RunPod key in the test workspace.
2. Choose the cheapest suitable GPU in the connected marketplace. Review the account, rate and maximum runtime. Start the session and note the provider resource ID and start time.
3. Connect to the session. Run the command below and record the GPU model.

~~~sh
nvidia-smi
~~~

4. In SCOPE, select **Stop GPU**. Wait for confirmation. Verify the instance is terminated in the AWS EC2 console or the Pod is deleted in RunPod. Record the stop and confirmation times.
5. Compare SCOPE’s estimated compute cost with the provider bill once usage posts. Record storage, public IP, and data transfer separately if billed. Check that the resource continues to stay terminated.

| Provider and region | Release | GPU and provider resource ID | Quoted rate and runtime | CUDA result | Termination evidence | Estimate and actual charge |
| --- | --- | --- | --- | --- | --- | --- |
| AWS | Pending | — | — | — | — | — |
| RunPod | Pending | — | — | — | — | — |

Report the observations in the test workspace or release notes. Redact credentials, session URLs, and customer account details from any public report.
