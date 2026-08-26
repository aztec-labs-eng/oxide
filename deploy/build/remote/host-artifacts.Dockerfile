# Generated build-context inputs shared by the source images. The remote builder publishes this
# tiny cache image under a digest of the source/toolchain inputs that produce the files.
FROM scratch

COPY noir-projects /repo/noir-projects
COPY yarn-project/l1-contracts/src/abis /repo/yarn-project/l1-contracts/src/abis
COPY yarn-project/noir-contracts.js/src /repo/yarn-project/noir-contracts.js/src
COPY yarn-project/noir-contracts.js/artifacts /repo/yarn-project/noir-contracts.js/artifacts
COPY yarn-project/noir-contracts.js/codegenCache.json /repo/yarn-project/noir-contracts.js/codegenCache.json
