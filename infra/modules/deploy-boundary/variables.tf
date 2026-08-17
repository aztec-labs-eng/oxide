variable "name" {
  description = "Name of the managed policy, e.g. `oxide-deploy-boundary`."
  type        = string
}

variable "deployable" {
  description = "What the boundary caps, for the policy description: `oxide`, `oxide resolver`, `oxide relayer`."
  type        = string
}

variable "ceiling_actions" {
  description = <<-EOT
    The Allow ceiling. A boundary caps, it does not grant — an action absent from this list is denied
    however wide the role's own policies are, so this is the list to widen when a deploy is denied
    something its inline policy plainly allows.
  EOT
  type        = list(string)
  validation {
    condition     = length(var.ceiling_actions) > 0
    error_message = "An empty ceiling denies everything, which is never what a deploy role wants."
  }
}
