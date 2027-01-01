# BSC Mainnet Measured Gas Costs, Relayer Gas Alerting & Future v5 Contract Design Note

> **Status:** Operational reference + **DESIGN-ONLY** future architecture note.  
> **ZERO Solidity changes in this document.** Live BSC Mainnet contracts remain on audited **`abiVersion=4`** deployed at block `141876129`.

---

## 1. Live BSC Mainnet Contract & Actor Inventory (Explicitly Labeled)

| Label | Network / Role | Address |
| :--- | :--- | :--- |
| `SiriusBridgeVault` | **BSC Mainnet (Chain 56) — Bridge Vault Contract (`abiVersion=4`)** | `0xBE370b017659058f83b2Ccf36C7980e086AF65a6` |
| `DepositForwarderFactory` | **BSC Mainnet (Chain 56) — CREATE2 Forwarder Factory Contract** | `0xD247C951519933dCc38767a162b2f3bd204A5BB4` |
| `BridgeTimelock` | **BSC Mainnet (Chain 56) — 48h Timelock Admin Contract** | `0x9Fb4BabE1B3D03a556c425936046D3e485634f3c` |
| `BEP-20 USDT` | **BSC Mainnet (Chain 56) — Canonical Binance-Peg USDT Token** | `0x55d398326f99059fF775485246999027B3197955` |
| `SAFE` | **BSC Mainnet (Chain 56) — 2-of-3 Gnosis Safe (Proposer/Executor/Canceller/Unpauser/RiskReducer)** | `0x20CB499B176124542b4366937A03c789a886451e` |
| `B4` (Guardian) | **BSC Mainnet (Chain 56) — Phone Guardian EOA (Pause-Only)** | `0x747215eA408dCEB484924238967aa06E5B352Ae2` |
| `B6` (Relayer) | **BSC Mainnet (Chain 56) — Hot Relayer Gas EOA (Zero Vault Roles)** | `0xC022a434dE59508Ed8c970b511956CCF22cCa599` |
| `B7` (Validator 1) | **BSC Mainnet (Chain 56) — Isolated Signer 1 EOA (`0 BNB`)** | `0x962e3d547099052Cbc14106a8Eb63c33946bb4A9` |
| `B8` (Validator 2) | **BSC Mainnet (Chain 56) — Isolated Signer 2 EOA (`0 BNB`)** | `0x87Dc799C590110E9d5a6cc51376532a7DBB05348` |
| `B9` (Validator 3) | **BSC Mainnet (Chain 56) — Isolated Signer 3 EOA (`0 BNB`)** | `0x3ffAeAFbf29aa7a897b6f63C571CE2A65C4362A0` |

---

## 2. Measured BSC Gas Costs (Simulated Unit Profile + Real Gate E Mainnet Data)

### 2.1 EVM Gas Unit Profile (`abiVersion=4`)
- **Direct Vault Deposit (`depositBNB` / `depositToken`):** `~540,000` gas (includes on-chain Base32 + SHA3-256 Sirius address checksum verification).
- **First Personal Forwarder Deposit (`deployAndSweepBNB` / `deployAndSweepToken`):** `~2,000,000` gas (CREATE2 proxy deployment + **three** redundant on-chain SHA3-256 Sirius checksum validations: inside `deployForwarder`, inside `computeAddress`, and again inside `SiriusBridgeVault.deposit*`).
- **Repeat Personal Forwarder Sweep (`deployAndSweep*` on already-deployed forwarder):** `~520,000` gas (skips CREATE2 deployment; still runs Factory + Vault checksum validation).
- **Relayed Withdrawal (`SiriusBridgeVault.withdraw` with 2-of-3 EIP-712 signatures):** `~140,000–190,000` gas (native BNB vs ERC-20 USDT transfer).

### 2.2 Real BSC Mainnet Gate E Measurements (`2027-01-01`, Relayer `B6`)
During Gate E (`8/8` live Mainnet bridge transfers — 4 sweeps + 4 withdrawals):

| Operation | BSC Mainnet Tx Hash | Measured BNB Paid by `B6` |
| :--- | :--- | :--- |
| First Forwarder CREATE2 Deploy + BNB Sweep (`IN:1`) | `0x68cc84113940a35adc61189ab1e5a9471e24bc54e60b580a5bfc66acc466b435` | `0.000103 BNB` |
| BNB Withdrawal Payout (`OUT:1`) | `0x889941b3cea8cc58fb4392d56be03190a5ad8c1a4b4d1a5abf229d1b4cff38a8` | `0.000009 BNB` |
| Repeat Forwarder BEP-20 USDT Sweep (`IN:2`) | `0x5ee04a84733d152a06e5367d1c37555bcf8a0b6b43159bb5410903663daf716f` | `0.000074 BNB` |
| BEP-20 USDT Withdrawal Payout (`OUT:2`) | `0x9b29f3565b6d9330536116e04cafc631c41ac79d4d0cb7a8ad1707cd6b2badf0` | `0.0000095 BNB` |
| **Total Across All 8 Gate E Txs (`IN:1..4` + `OUT:1..4`)** | `B6`: `0.015000` → `0.014647 BNB` | **`0.000353 BNB`** (~`$0.22`) |

### 2.3 Derived Proactive Relayer Low-Gas Alert Threshold (`BSC_RELAYER_LOW_GAS_BNB`)
- At normal BSC Mainnet gas prices (`~0.05–0.1 gwei`), measured Gate E Mainnet costs were **`0.000103 BNB`** for a first-time forwarder deploy+sweep, **`0.000074 BNB`** for a repeat sweep, and **`0.000009 BNB`** for a withdrawal.
- During a severe BSC congestion spike (`~1–3+ gwei`), a `2.0M`-gas deploy+sweep can rise to `~0.002–0.006+ BNB`.
- Therefore `dashboard/bridge_relayer.js` defaults **`BSC_RELAYER_LOW_GAS_BNB = 0.005` BNB** (checked every 15 min, hourly Telegram warning when `B6 < 0.005 BNB`):
  - **Operational caveat (Astra `S76-A04`):** A fixed BNB threshold is an **early-warning floor**, NOT a hard guarantee under extreme BSC gas-price spikes. Operators should adjust `BSC_RELAYER_LOW_GAS_BNB` upward when scaling public volume or during high BSC gwei regimes, and maintain a healthy operating buffer (`>= 0.015–0.05 BNB`).

---

## 3. DESIGN ONLY (No Code — LOW PRIORITY) — Future v5 Single-Checksum Contract Architecture

> **Priority: LOW PRIORITY (Defer Indefinitely Unless Volume/Gas Materially Changes).**  
> Live BSC Mainnet Gate E measurements (`2027-01-01`) confirmed first-time forwarder deploy+sweep costs only **`0.000103 BNB`** (~`$0.06`), repeat sweep costs **`0.000074 BNB`** (~`$0.04`), and withdrawal costs **`0.000009 BNB`** (~`$0.005`) — total `0.000353 BNB` (~`$0.22`) across 8 live transactions. The engineering cost, trust-boundary expansion, and full Gate A–E re-audit/re-deployment overhead of a v5 Vault far outweigh a few cents of gas at current and early public beta volumes. Consider v5 **only** if high-volume onboarding or sustained multi-gwei BSC fees make duplicate SHA3-256 checks materially expensive.

### 3.1 Redundancy in Current `abiVersion=4`
In `abiVersion=4`, a first-time forwarder deposit runs the full on-chain Base32 + SHA3-256 Sirius checksum verifier **three times** in one transaction:
1. `DepositForwarderFactory.deployForwarder(siriusAddress)` verifies the Sirius checksum.
2. `DepositForwarderFactory.computeAddress(siriusAddress)` (called internally / via `computeSalt`) verifies the Sirius checksum a second time.
3. `SiriusBridgeVault.depositBNBFor` / `depositTokenFor` verifies the Sirius checksum a third time when the forwarder sweeps funds into the Vault.

### 3.2 Proposed v5 Single-Checksum Architecture (Design Only)
1. **Factory (`DepositForwarderFactoryV5`):**
   - Validate the Sirius Base32 + SHA3-256 checksum **once** inside an internal helper `_computeSaltValidated(siriusAddress)` used by `deployForwarder` (and external `computeAddress` for callers).
   - Maintain an immutable mapping `mapping(address => bytes32) public forwarderSiriusHash` (or `mapping(address => bool) public isFactoryForwarder`) set strictly when `deployForwarder` deploys a forwarder after passing checksum validation.
2. **Vault (`SiriusBridgeVaultV5`):**
   - Store immutable `address public immutable trustedFactory;` set at Vault construction (or one-time Timelock-governed binding).
   - Keep full on-chain Sirius checksum validation mandatory for all **direct** `depositBNB` / `depositToken` calls from arbitrary `msg.sender`.
   - For calls originating strictly from a `msg.sender` where `trustedFactory.isFactoryForwarder(msg.sender) == true` (and binding the forwarder's immutable `siriusAddress` set at CREATE2 deployment), Vault skips the redundant 3rd checksum validation.
   - **Expected gas savings:** Reduces first-time forwarder deploy+sweep from `~2.0M` → `~1.0–1.2M` gas and repeat sweeps from `~520k` → `~180k–240k` gas.

### 3.3 Exact Trust-Boundary Delta
- **In `abiVersion=4`:** `SiriusBridgeVault` trusts **nobody** (not even `DepositForwarderFactory`) for Sirius address validity — the Vault itself independently rejects any malformed Sirius address regardless of caller.
- **In v5:** `SiriusBridgeVault` **adds a trust dependency on `DepositForwarderFactory`** (specifically: a bug in Factory's `isFactoryForwarder` registration or forwarder constructor validation could allow an invalid Sirius destination string to emit a `Deposited` event on Vault, which the off-chain relayer would then refuse to settle on Sirius, stranding user funds until manual recovery or Timelock rescue).
- **Mitigation requirement for v5:** `trustedFactory` MUST be immutable (non-upgradeable, no admin swap without full Vault redeploy), `isFactoryForwarder` MUST be write-once strictly inside the single validated CREATE2 deployment path, and Foundry invariants MUST prove `isFactoryForwarder[addr] == true ==> SiriusAddressLib.isValid(addr.siriusAddress, prefix)`.

### 3.4 Mandatory Re-Verification Checklist If Vault/Factory Is Ever Redeployed
Redeploying `SiriusBridgeVault` creates a **brand-new contract address** and invalidates prior on-chain operational sign-offs. Before accepting a single dollar of user TVL on a v5 Vault, ALL of the following MUST be re-executed from scratch:
1. **Static & Fuzz Audits:** Full Hardhat suite, Foundry fuzz + invariant suite (including new Factory↔Vault trust invariants), Slither (`--fail-medium`), and independent security review (Astra AI).
2. **Drain & Sunset v4:** Announce migration window, pause v4 deposits (keep v4 withdrawals open until all user balances exit or are explicitly migrated), reconcile v4 `backingReserveWei == 0`, sweep accrued fees via 48h Timelock.
3. **Fresh v5 Deployment & Role Verification (`Stage 4`):** Deploy v5 `BridgeTimelock` (or bind existing 48h Timelock if reused with Safe verification), v5 `SiriusBridgeVault`, and v5 `DepositForwarderFactory`; independently verify across 2+ BSC Mainnet RPCs that `DEFAULT_ADMIN_ROLE = Timelock`, `UNPAUSER/RISK_REDUCER = SAFE`, `GUARDIAN = B4`, temp deployer holds `0` roles, and exact bytecode matches Sourcify verification.
4. **Re-Run Gate A:** Live Phone Guardian (`B4`) `pause()` via updated `/guardian-pause.html` + 2-of-3 `SAFE` `unpause()` on the new empty v5 Vault.
5. **Re-Run Gate B:** Live 48h `BridgeTimelock` `schedule()` + `cancel()` targeting the new v5 Vault.
6. **Watchtower & Config Cutover (`Gate D`):** Update `BSC_MAINNET_VAULT_ADDRESS`, `BSC_MAINNET_FACTORY_ADDRESS`, `BSC_VAULT_DEPLOY_BLOCK` on ThinkPad `/etc/sirius-clob/api.env`, Cloudflare Watchtower (`wrangler.toml` + fresh KV cursor), and Frontend `VITE_*` pins; complete clean empty-vault observation (`Gate D.1–D.3`).
7. **Re-Run Gate E:** Full BNB + USDT sequential deposit/withdrawal round trips (testing BOTH first CREATE2 deploy+sweep and repeat sweep on the new v5 Factory!) + zero-backing reconciliation before opening to public users.
