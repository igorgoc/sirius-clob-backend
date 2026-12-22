# Deprecated: Standalone `deploy/validator-node/` Package

This standalone package was removed in `rc-9` because it predated the `rc-1`–`rc-8` security hardening (mTLS `executor/grpc_tls.js`, encrypted keystores, and isolated local BSC signers).

For supported production and soak deployments, use the hardened root stack:
- **Production Mainnet (`BRIDGE_MODE=single_host_capped`):** `docker-compose.prod.yml` and `docs/MAINNET_SWITCHOVER_CHECKLIST.md`
- **Testnet 2-of-3 Soak:** `docker-compose.testnet-2of3-soak.yml` and `docs/TESTNET_2OF3_SOAK_GUIDE.md`
- **Hardened Executor Source:** `executor/`
