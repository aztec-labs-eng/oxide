# Return every mutating Terraform resource change that is unsafe for pre-destroy reconciliation.
# An empty array is the only applyable result. Reads and no-ops are non-mutating and ignored.

def changed_keys:
  (.change.before // {}) as $before
  | (.change.after // {}) as $after
  | (($before | keys) + ($after | keys) | unique)
  | map(select($before[.] != $after[.]));

def allowed_keys($type):
  if $type == "aws_ecr_repository" then ["force_delete"]
  elif $type == "aws_s3_bucket" then ["force_destroy"]
  elif $type == "aws_db_instance" then
    ["deletion_protection", "skip_final_snapshot", "final_snapshot_identifier"]
  elif $type == "aws_dynamodb_table" then ["deletion_protection_enabled"]
  elif $type == "aws_secretsmanager_secret" then ["recovery_window_in_days"]
  elif $type == "aws_kms_key" then ["deletion_window_in_days"]
  else []
  end;

def desired_value($type; $key; $value):
  if $type == "aws_ecr_repository" and $key == "force_delete" then $value == true
  elif $type == "aws_s3_bucket" and $key == "force_destroy" then $value == true
  elif $type == "aws_db_instance" and $key == "deletion_protection" then $value == false
  elif $type == "aws_db_instance" and $key == "skip_final_snapshot" then $value == true
  elif $type == "aws_db_instance" and $key == "final_snapshot_identifier" then $value == null
  elif $type == "aws_dynamodb_table" and $key == "deletion_protection_enabled" then $value == false
  elif $type == "aws_secretsmanager_secret" and $key == "recovery_window_in_days" then $value == 0
  elif $type == "aws_kms_key" and $key == "deletion_window_in_days" then $value == 7
  else false
  end;

def safe_update($resource; $keys):
  $resource.change.actions == ["update"]
  and ($keys | length) > 0
  and all($keys[]; . as $key | allowed_keys($resource.type) | index($key) != null)
  and all(
    $keys[];
    . as $key
    | (($resource.change.after_unknown // {})[$key] != true)
      and desired_value($resource.type; $key; $resource.change.after[$key])
  );

[
  .resource_changes[]?
  | select(.change.actions != ["no-op"] and .change.actions != ["read"])
  | . as $resource
  | changed_keys as $keys
  | select(safe_update($resource; $keys) | not)
  | {
      address,
      type,
      actions: .change.actions,
      changed: $keys
    }
]
