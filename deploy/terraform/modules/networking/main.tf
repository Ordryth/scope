resource "aws_vpc" "scope" {
  cidr_block           = var.cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = var.name }
}
resource "aws_internet_gateway" "scope" {
  vpc_id = aws_vpc.scope.id
  tags   = { Name = var.name }
}
resource "aws_subnet" "public" {
  count             = length(var.zones)
  vpc_id            = aws_vpc.scope.id
  availability_zone = var.zones[count.index]
  cidr_block        = cidrsubnet(var.cidr, 4, count.index)
  tags              = { Name = "${var.name}-public-${var.zones[count.index]}" }
}
resource "aws_subnet" "private" {
  count             = 2
  vpc_id            = aws_vpc.scope.id
  availability_zone = var.zones[count.index]
  cidr_block        = cidrsubnet(var.cidr, 4, count.index + 2)
  tags              = { Name = "${var.name}-private-${var.zones[count.index]}" }
}
resource "aws_route_table" "public" {
  vpc_id = aws_vpc.scope.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.scope.id
  }
}
resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}
resource "aws_eip" "nat" {
  count  = var.nat_per_az ? 2 : 1
  domain = "vpc"
}
resource "aws_nat_gateway" "scope" {
  count         = length(aws_eip.nat)
  allocation_id = aws_eip.nat[count.index].id
  subnet_id     = aws_subnet.public[count.index].id
  depends_on    = [aws_internet_gateway.scope]
}
resource "aws_route_table" "private" {
  count  = 2
  vpc_id = aws_vpc.scope.id
  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.scope[var.nat_per_az ? count.index : 0].id
  }
}
resource "aws_route_table_association" "private" {
  count          = 2
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private[count.index].id
}
resource "aws_security_group" "client" {
  for_each    = toset(["worker", "api"])
  name_prefix = "${var.name}-${each.key}-"
  description = "Outbound access for SCOPE ${each.key}"
  vpc_id      = aws_vpc.scope.id
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
