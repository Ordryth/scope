environment        = "dev"
instance_types     = ["g5.xlarge"]
max_vcpus          = 20
nat_per_az         = false
enable_rds         = false
monthly_budget_usd = 100

additional_gpu_pools = {
  "g4dn.xlarge" = 4 # T4
  "g6.xlarge"   = 4 # L4
  "g6e.xlarge"  = 4 # L40S
}
additional_gpu_worker_tag = "gpu-catalog-v1"
