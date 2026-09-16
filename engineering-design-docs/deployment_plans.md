# Desired state and saved plans

The saved-plan engine records the desired deployment graph and each resource observation. A plan fixes the environment, implementation digest, input digest, operation and target dependency closure. Resource providers supply observations and apply operations. The engine executes selected resources in dependency order.

Apply checks the graph and observed state before it writes. It reads each resource and its full prerequisite closure again before that resource runs. A changed external resource invalidates the plan. A changed apply guard blocks pending work; completed recovery relies on the provider’s exact postcondition check. A completed resource must retain its checked state. Incomplete resources can reach their exact intended completed state after a lost successful response.

Intermediate recovery states are explicit plan inputs. If a recovery state names a constructor prerequisite, that prerequisite must have completed after the plan was saved. Matching an intermediate state alone does not permit a changed apply guard. A partial infrastructure change that has no declared recovery state needs a new residual plan.

Publication, trust approval, cutover, funding and frontend publication use separate operations. A plan includes dependencies from other operations, but those dependencies must already be complete. A broad target does not select actions from another operation.

The engine is implemented. Provider integration and the deploy command flow remain under construction. A checksum detects document changes; it does not authenticate a plan. Keep saved plans under the same access controls as deployment credentials.
