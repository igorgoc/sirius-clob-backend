// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title SiriusAddressChecksum
 * @notice Full on-chain validation for ProximaX Sirius Catapult 40-character Base32 plain addresses:
 *         1. Exact 40-character RFC 4648 Base32 alphabet (`A-Z`, `2-7`), decoded into 25 raw bytes.
 *         2. Exact Sirius network byte match:
 *            - `0xB8` (184) for Mainnet (`X...`)
 *            - `0xA8` (168) for Testnet 2 (`V...`)
 *            (Rejects spoofed network bytes like 0xB9..0xBF that also begin with 'X' in Base32.)
 *         3. Exact 4-byte NIST FIPS-202 SHA3-256 checksum verification:
 *            `decoded[21..24] == SHA3_256(decoded[0..20])[0..3]`
 *            (Uses standard FIPS-202 domain suffix 0x06, NOT EVM pre-standard Keccak-256 0x01.)
 */
library SiriusAddressChecksum {
    uint8 internal constant SIRIUS_MAINNET_NET_BYTE = 0xB8; // 184 -> 'X'
    uint8 internal constant SIRIUS_TESTNET_NET_BYTE = 0xA8; // 168 -> 'V'

    /**
     * @notice Returns true iff `addr` is a canonical 40-char Sirius Base32 address for `expectedPrefix`
     *         ('X' for Mainnet, 'V' for Testnet 2) with a valid NIST FIPS-202 SHA3-256 4-byte checksum.
     */
    function isValidSiriusAddress(string calldata addr, bytes1 expectedPrefix) internal pure returns (bool) {
        bytes memory b = bytes(addr);
        if (b.length != 40) return false;

        uint8 expectedNetByte;
        if (expectedPrefix == bytes1("X")) {
            expectedNetByte = SIRIUS_MAINNET_NET_BYTE;
        } else if (expectedPrefix == bytes1("V")) {
            expectedNetByte = SIRIUS_TESTNET_NET_BYTE;
        } else {
            return false;
        }

        // Decode 40 Base32 characters (5 groups x 8 chars -> 5 groups x 5 bytes = 25 bytes)
        bytes memory raw = new bytes(25);
        unchecked {
            for (uint256 g = 0; g < 5; ++g) {
                uint256 baseIdx = g * 8;
                uint64 acc = 0;
                for (uint256 k = 0; k < 8; ++k) {
                    uint8 c = uint8(b[baseIdx + k]);
                    uint64 v;
                    if (c >= 0x41 && c <= 0x5A) {
                        v = uint64(c - 0x41); // 'A'-'Z' -> 0..25
                    } else if (c >= 0x32 && c <= 0x37) {
                        v = uint64(c - 0x32 + 26); // '2'-'7' -> 26..31
                    } else {
                        return false;
                    }
                    acc = (acc << 5) | v;
                }
                uint256 outIdx = g * 5;
                raw[outIdx] = bytes1(uint8(acc >> 32));
                raw[outIdx + 1] = bytes1(uint8(acc >> 24));
                raw[outIdx + 2] = bytes1(uint8(acc >> 16));
                raw[outIdx + 3] = bytes1(uint8(acc >> 8));
                raw[outIdx + 4] = bytes1(uint8(acc));
            }
        }

        // Exact network byte check (prevents e.g. 0xB9..0xBF passing a naive b[0] == 'X' prefix test)
        if (uint8(raw[0]) != expectedNetByte) return false;

        // Compute first 4 bytes of NIST FIPS-202 SHA3-256(raw[0..20]) as little-endian uint32
        uint32 expectedChecksumLe = _sha3First4Of21Bytes(raw);
        uint32 actualChecksumLe = uint32(uint8(raw[21]))
            | (uint32(uint8(raw[22])) << 8)
            | (uint32(uint8(raw[23])) << 16)
            | (uint32(uint8(raw[24])) << 24);

        return actualChecksumLe == expectedChecksumLe;
    }

    /**
     * @dev Single-block NIST FIPS-202 SHA3-256 over the first 21 bytes of `raw`.
     *      Rate r = 136 bytes (17 x 64-bit little-endian lanes), capacity c = 64 bytes.
     *      Domain separator + pad10*1 puts 0x06 at byte 21 (lane 2, shift 40) and 0x80 at byte 135 (lane 16, shift 56).
     *      Returns the first 4 bytes of the digest packed as a little-endian uint32 (low 32 bits of lane 0).
     */
    function _sha3First4Of21Bytes(bytes memory raw) private pure returns (uint32) {
        uint64[25] memory a;
        unchecked {
            a[0] = uint64(uint8(raw[0]))
                | (uint64(uint8(raw[1])) << 8)
                | (uint64(uint8(raw[2])) << 16)
                | (uint64(uint8(raw[3])) << 24)
                | (uint64(uint8(raw[4])) << 32)
                | (uint64(uint8(raw[5])) << 40)
                | (uint64(uint8(raw[6])) << 48)
                | (uint64(uint8(raw[7])) << 56);

            a[1] = uint64(uint8(raw[8]))
                | (uint64(uint8(raw[9])) << 8)
                | (uint64(uint8(raw[10])) << 16)
                | (uint64(uint8(raw[11])) << 24)
                | (uint64(uint8(raw[12])) << 32)
                | (uint64(uint8(raw[13])) << 40)
                | (uint64(uint8(raw[14])) << 48)
                | (uint64(uint8(raw[15])) << 56);

            a[2] = uint64(uint8(raw[16]))
                | (uint64(uint8(raw[17])) << 8)
                | (uint64(uint8(raw[18])) << 16)
                | (uint64(uint8(raw[19])) << 24)
                | (uint64(uint8(raw[20])) << 32)
                | (uint64(0x06) << 40);

            // Final padding bit at byte index 135 (lane 16, byte 7)
            a[16] = uint64(0x80) << 56;

            uint64[24] memory rc = [
                uint64(0x0000000000000001), uint64(0x0000000000008082),
                uint64(0x800000000000808a), uint64(0x8000000080008000),
                uint64(0x000000000000808b), uint64(0x0000000080000001),
                uint64(0x8000000080008081), uint64(0x8000000000008009),
                uint64(0x000000000000008a), uint64(0x0000000000000088),
                uint64(0x0000000080008009), uint64(0x000000008000000a),
                uint64(0x000000008000808b), uint64(0x800000000000008b),
                uint64(0x8000000000008089), uint64(0x8000000000008003),
                uint64(0x8000000000008002), uint64(0x8000000000000080),
                uint64(0x000000000000800a), uint64(0x800000008000000a),
                uint64(0x8000000080008081), uint64(0x8000000000008080),
                uint64(0x0000000080000001), uint64(0x8000000080008008)
            ];

            uint8[24] memory piLanes = [
                uint8(10), 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4,
                15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1
            ];

            uint8[24] memory rhoOffsets = [
                uint8(1), 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14,
                27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44
            ];

            uint64[5] memory bc;

            for (uint256 round = 0; round < 24; ++round) {
                // Theta
                bc[0] = a[0] ^ a[5] ^ a[10] ^ a[15] ^ a[20];
                bc[1] = a[1] ^ a[6] ^ a[11] ^ a[16] ^ a[21];
                bc[2] = a[2] ^ a[7] ^ a[12] ^ a[17] ^ a[22];
                bc[3] = a[3] ^ a[8] ^ a[13] ^ a[18] ^ a[23];
                bc[4] = a[4] ^ a[9] ^ a[14] ^ a[19] ^ a[24];

                for (uint256 x = 0; x < 5; ++x) {
                    uint64 nextCol = bc[(x + 1) % 5];
                    uint64 t = bc[(x + 4) % 5] ^ ((nextCol << 1) | (nextCol >> 63));
                    a[x] ^= t;
                    a[x + 5] ^= t;
                    a[x + 10] ^= t;
                    a[x + 15] ^= t;
                    a[x + 20] ^= t;
                }

                // Rho & Pi
                uint64 cur = a[1];
                for (uint256 i = 0; i < 24; ++i) {
                    uint256 j = piLanes[i];
                    uint64 tmp = a[j];
                    uint64 r = uint64(rhoOffsets[i]);
                    a[j] = (cur << r) | (cur >> (uint64(64) - r));
                    cur = tmp;
                }

                // Chi
                for (uint256 y = 0; y < 25; y += 5) {
                    bc[0] = a[y];
                    bc[1] = a[y + 1];
                    bc[2] = a[y + 2];
                    bc[3] = a[y + 3];
                    bc[4] = a[y + 4];
                    a[y] ^= (~bc[1]) & bc[2];
                    a[y + 1] ^= (~bc[2]) & bc[3];
                    a[y + 2] ^= (~bc[3]) & bc[4];
                    a[y + 3] ^= (~bc[4]) & bc[0];
                    a[y + 4] ^= (~bc[0]) & bc[1];
                }

                // Iota
                a[0] ^= rc[round];
            }

            return uint32(a[0]);
        }
    }
}
