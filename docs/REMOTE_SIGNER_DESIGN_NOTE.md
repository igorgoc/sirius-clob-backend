# Design Note: Upgrading to Multi-Host Remote Signers (Post-Beta)

This note outlines how to upgrade from `BRIDGE_MODE=single_host_capped` (single Ubuntu x86_64 server) to
independent multi-host signing **with zero smart-contract changes** (the live Mainnet `SiriusBridgeVault`
`0xBE370b017659058f83b2Ccf36C7980e086AF65a6` currently runs 2-of-3 `B7–B9` and natively supports upgrading up to 3-of-5 — or any M-of-N up to 15 — via 48h `BridgeTimelock` `setValidatorSet`).

## 1. Splitting Signers Across Separate Hosts
- **Target topology:** 5 independent signer nodes across ≥2 cloud providers / jurisdictions (or independent operators), plus 1 stateless API/relayer host.
- **Signer daemon responsibilities (each host holds 1 key only):**
  - Exposes a minimal mTLS endpoint (`POST /sign-withdrawal`, `GET /health`).
  - Does **not** blindly sign requests from the API/relayer. Instead, each signer independently queries its **own** Sirius node RPC to confirm the burn transaction finality, recipient memo (`BSC:0x...`), amount, and fee before signing the EIP-712 digest.
  - Enforces local per-tx and 24h rate limits matching the vault config.
- **Relayer / API responsibilities:**
  - Holds **zero** validator signing keys.
  - Fans out withdrawal signing requests over mTLS (WireGuard or pinned client certs) to the 5 signer hosts, collects ≥3 valid signatures, sorts ascending by signer address, and submits `vault.withdraw(...)` (or returns the proof for user self-claim).
- **Zero-contract-change migration:**
  - Generate 5 new keys on the 5 remote hosts.
  - Schedule `SiriusBridgeVault.setValidatorSet([newV1..newV5], 3)` via `BridgeTimelock` (48h delay).
  - Switch `BRIDGE_MODE` from `single_host_capped` to `remote_quorum` once executed.

## 2. Cloud KMS / HSM vs. Encrypted Keystore Files
| Criterion | Encrypted Keystore Files (`AES-256-GCM + scrypt`) | Cloud KMS / HSM (AWS KMS, GCP Cloud KMS, Azure Key Vault) |
| :--- | :--- | :--- |
| **Private key extraction** | Key exists in signer process RAM after boot unlock (root on that host can dump RAM). | Raw private key **never leaves the HSM**; host only sends digest and receives secp256k1 signature. |
| **Operational complexity** | Low — works on any Ubuntu x86_64 server or bare-metal machine, easy offline backup. | Medium — requires IAM/VPC policies, cloud-specific SDK (`@aws-sdk/client-kms`), DER→(r,s,v) secp256k1 conversion, and vendor lock-in. |
| **Cost** | €0 extra (included in VPS). | ~$1/key/month + per-signature API fees. |
| **Recommended path** | Use encrypted keystore files during single-host capped beta (with strict caps + offline Safe/Guardian). | Adopt Cloud KMS (or dedicated YubiHSM / AWS Nitro Enclaves) for at least 3 of the 5 remote signers before raising Mainnet caps significantly. |
