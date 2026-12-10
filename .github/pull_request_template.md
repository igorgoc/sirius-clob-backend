## Summary
- What changed and why:

## Money-Path PR Checklist
*(Required for any change touching bridge contracts, signers, quorum, relayer, watchtower, Docker Compose, or unlock/deploy scripts)*

- [ ] **Branch + PR only:** Change is on a feature/security branch (never pushed straight to `main`).
- [ ] **CI green before merge:** `Backend & Bridge Smart Contracts CI` (all backend suites + Watchtower + Hardhat + Foundry) passed on the latest commit.
- [ ] **Zero plaintext keys:** No private keys, passphrases, or tokens added to repo, Docker image, or env files; `scripts/check_no_keys_on_disk.sh` expectations preserved.
- [ ] **Mainnet fail-closed guards intact:**
  - `clob-api` refuses Mainnet boot without `>= threshold` distinct `BSC_SIGNER_ENDPOINTS` and zero validator keys.
  - `bsc-signer-1..3` refuse boot without all 3 `forbiddenBurnSenders` (bridge, hot-float, cold issuer).
  - External Watchtower refuses Mainnet silent run unless `ALERT_ON_RESERVE_DEFICIT="true"`.
- [ ] **Tests added/updated:** Real-env / adversarial test added for every new security invariant.
- [ ] **Rollout & rollback noted:** If ThinkPad deployment or env-file updates are needed, exact steps are documented in the PR description or runbook.
