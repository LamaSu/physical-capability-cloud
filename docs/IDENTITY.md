# Identity

## Asset

The gateway records the devices registered within a kernel, such as machines, sensors and cameras, as rows of the kernel_devices table. Each row names its kernel.

Adopted 2026-12-05:

- A serial number alone must not be treated as universally unique or sufficient proof of physical identity.

Adopted 2026-12-08:

- An asset is one physical machine.

## Owner

Adopted 2026-12-05:

- An owner may receive compensation where a valid accepted agreement establishes that entitlement.

Adopted 2026-12-08:

- An asset's owner is the party that holds title to it.

## Host

Adopted 2026-12-05:

- A host may receive compensation where a valid accepted agreement establishes that entitlement.

Adopted 2026-12-08:

- A host is the party that provides the place where an asset runs: space, power and network.

## Operator

The operator's principal id is written eip155:<chainId>:0x<address>, with the address in lower case.

Adopted 2026-12-05:

- The responsible operator's signature is the source of authorization for the machine's operating envelope. PCC may independently validate or attest to its eligibility for participation, but PCC must not replace the operator's physical operating authority.
- The operator's wallet key should move off the computer that runs the node before mainnet.

Adopted 2026-12-08:

- The operator is the person or organization that runs an asset and answers for it.

## Node

pcc-node keeps a kernel id in its configuration, set by the installer or the operator or else generated in the form kernel-<12 hex digits>, and registers with the gateway under that id as a row of the shop_kernels table. print-host is configured with a kernel id and a device id.

Adopted 2026-11-24:

- The link to a machine should be between the operator's agent and the operator's own machine. PCC should only show the parameters needed to run a job, and should never control an operator's machines directly.

Adopted 2026-11-25:

- pcc-node, onboard-kit and print-host are to be unified into one operator-side edge design.

Adopted 2026-12-05:

- Keeping the central gateway is an initial implementation decision, not a permanent protocol constraint. Preserve independently controlled nodes, portable records and the possibility of alternative compatible gateways.

Adopted 2026-12-08:

- A node is the edge software on the operator's side that connects the operator's assets to a gateway.

## Device key

For each kernel, the gateway records at most one signer: an Ed25519 public key or a secp256k1 address. It records a kernel's signer only when the registration request carries a proof signed by that key, and only while the kernel has no signer.

A device key's principal id is written ed25519:0x<public key>, with the key in lower case.

Adopted 2026-12-05:

- Device keys and session keys must use Ed25519. Only the operator's principal may use secp256k1.
- Each key must have one purpose, written into its key file, and must carry a notAfter time.
- A key must be made by an explicit keygen step that writes a public identity file. A key found on disk must never be adopted.
- When a key is rotated, the new key must be registered under a statement signed by the old key. The gateway must publish a list of revoked keys.
- Every evidence event, and every session key's scope, must carry the claim digest, jobId, kernelId, settlementUnitId and challengeNonce.

## Capability

The gateway stores each kind of work a kernel offers as a capability: a row of the capabilities table that names exactly one kernel.

Adopted 2026-11-24:

- Which of the operator's assets performs a capability should be chosen on the operator's side, not by PCC.

## Contribution

The contributes_to_capabilities column of the kernel_devices table, which lists the capabilities a device takes part in, is a different use of the word.

Adopted 2026-12-05:

- Hardware designers, manufacturers, equipment owners, hosts, software developers and other contributors may receive compensation where a valid accepted agreement establishes that entitlement.
- Technical provenance or manufacturing identity alone creates no automatic royalty.
- Pre-existing IP, general know-how, third-party rights, operator technology and separately licensed contributions remain with their applicable rights holders unless expressly transferred.

Adopted 2026-12-08:

- A contribution is an input to a job, such as a design, a model, a method, software or equipment, that has a rights holder.

## Signed messages

Adopted 2026-12-05:

- Every signed message must start with a versioned tag of the form PCC:<protocol>:<purpose>:vN, or be EIP-712, and the signing API must take typed input and compute the preimage itself.
