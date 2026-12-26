import { getAddress, keccak256, toHex } from "viem";

/** An invented payment recipient for tests that switch payments on: no known account, derived from a TEST_ value. */
export const TEST_PAYMENT_RECIPIENT = getAddress(keccak256(toHex("TEST_payment_recipient")).slice(0, 42));
