environment        = "prod"
vpc_cidr           = "10.43.0.0/16"
instance_types     = ["p4d.24xlarge"]
max_vcpus          = 480
nat_per_az         = true
enable_rds         = true
db_instance_class  = "db.m6g.large"
monthly_budget_usd = 2000
