# Bash deployment scripts

Operator and CI entrypoints are grouped by deployment area. The files in `lib/`
are sourced by other scripts.

## Layout

| Directory | Scripts |
| --- | --- |
| `shared/` | `install_aztec.sh`, `seed_secrets.sh`, `ci_ref_allowed.sh` |
| `etherplan/` | `etherplan_backend_config.sh`, `etherplan_workspace.sh`, `run_etherplan.sh`, `run_l1_operations.sh` |
| `bridge/` | `prepare_bridge_deployment.sh`, `select_bridge_backend.sh`, `deploy_bridge_contracts.sh`, `deploy_bridge.sh`, `initialize_portal.sh` |
| `relayer/` | `prepare-relayer-image.sh`, `build_relayer_image.sh`, `apply_relayer_foundation.sh`, `apply_relayer_runtime.sh`, `relayer_state.sh`, `set_relayer_submission.sh` |
| `names/` | `apply_names_release.sh` |
| `resolver/` | `prepare-resolver-image.sh`, `bootstrap_resolver_foundation.sh`, `bootstrap_resolver_db.sh`, `apply_resolver_foundation.sh`, `apply_resolver_runtime.sh`, `build_resolver_image.sh`, `configure_resolver_db_url.sh`, `start_resolver_watcher.sh` |
| `tee/` | `build_enclave.sh`, `publish_enclave.sh`, `check_tee_eif.sh`, `check_tee_pcr0.sh`, `tee_pcr0_approval.sh`, `tee_release_prepare.sh`, `tee_release_build.sh`, `tee_release_publish.sh`, `tee_release_finish.sh`, `tee_service_release.sh`, `prepare_tee_tfvars.sh`, `apply_tee.sh`, `verify_tee_fleet.sh`, `publish_verified_fleet.sh`, `update_tee_fleet.sh` |
| `lib/` | `relayer_common.sh`, `resolver_common.sh` |

The deploy CLI maps command names to these directories. Workflows and guides
use the same paths when invoking scripts directly.
