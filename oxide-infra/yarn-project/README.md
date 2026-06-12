# yarn-project

TypeScript workspaces for oxide-infra.

Workspaces (`@oxide/*`):

- `resolver-lib/` — placeholder for the off-chain resolver/gateway logic.

```
./bootstrap.sh                # yarn install + build every @oxide workspace
./bootstrap.sh format [--check] [<pkg>...]
./bootstrap.sh lint           # / lint:fix
./bootstrap.sh test
./bootstrap.sh clean-lite     # remove dest/
./bootstrap.sh clean          # git clean -ffdx . (scoped to yarn-project/)
```
