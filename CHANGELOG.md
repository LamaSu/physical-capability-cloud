# Changelog

All notable changes to **Physical Capability Cloud (PCC)** are documented here.

PCC is an open cloud control plane for physical manufacturing capabilities — "AWS for the physical world." Shop Kernels are Availability Zones. Capabilities are the billable unit (not machines — what machines *can do*). Settlement flows through milestone escrow on-chain. Verification is sovereign: IPFS-pinned evidence, Lit Protocol encrypted bundles, Bittensor-validated quality, W3C DIDs, and ZK Merkle proofs.

This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

---

## 1.0.0 (2026-12-17)


### Features

* **adk:** bring the machine, sensor and camera adapter examples into the ADK ([043839f](https://github.com/LamaSu/physical-capability-cloud/commit/043839fcab69ea19ae01eed2794d1a859fc94828))
* **adk:** bring the machine, sensor and camera adapter examples into the ADK ([5311c00](https://github.com/LamaSu/physical-capability-cloud/commit/5311c0034d4d01564d82074b7610776273e631f2))
* **adk:** carry the onboarding runbook and the agent's rules as a pinned, hashed context module ([9251012](https://github.com/LamaSu/physical-capability-cloud/commit/9251012fb8eeac35d3f8c818fb40529784e2cb93))
* **adk:** carry the onboarding runbook and the agent's rules as a pinned, hashed context module ([21a01c8](https://github.com/LamaSu/physical-capability-cloud/commit/21a01c80e5c7ccc397e5915ef521cd377c604704))
* **adk:** check a kernel and capability listing locally, before the agent sends it ([40cc706](https://github.com/LamaSu/physical-capability-cloud/commit/40cc7064241becbde4317fde349953988922114b))
* **adk:** check a kernel and capability listing locally, before the agent sends it ([17cea7a](https://github.com/LamaSu/physical-capability-cloud/commit/17cea7a532571697088241ff327e7a14d303c0d8))
* **adk:** give the ADK each tool's description and input schema, and the package's own instructions ([8b0ebf6](https://github.com/LamaSu/physical-capability-cloud/commit/8b0ebf67105d4821e49e0f98fe96cd223be8f97c))
* **adk:** give the ADK each tool's description and input schema, and the package's own instructions ([30b6749](https://github.com/LamaSu/physical-capability-cloud/commit/30b67492b1116d594e3b3b7e0a6c574e39abbeb2))
* **agent-pack:** drop 56 unbacked tools and re-pin the pack to 2.19.7 (G3+G7 r3) (Sol) ([11d0c6f](https://github.com/LamaSu/physical-capability-cloud/commit/11d0c6ff85903fe9834832c4171a8198df8ebde0))
* **agent-pack:** drop 56 unbacked tools and re-pin the pack to 2.19.7 (G3+G7 r3) (Sol) ([40cbcc4](https://github.com/LamaSu/physical-capability-cloud/commit/40cbcc42e485cad7c02259650e10822a37b0881e))
* **agent-support:** the user's agent identifies the machine with its own model ([e43e3d4](https://github.com/LamaSu/physical-capability-cloud/commit/e43e3d4af3732bf93ef14301a4c9e329bde35201))
* **agent-support:** the user's agent identifies the machine with its own model ([fb72468](https://github.com/LamaSu/physical-capability-cloud/commit/fb72468edec2c6d181de281ab4f707f47eb0b043))
* **contracts,gateway:** gate a bonded plan's job funding on its terms ([ab1cc4c](https://github.com/LamaSu/physical-capability-cloud/commit/ab1cc4c9aaf51447c4a4e04c927be30e5179f276))
* **contracts,gateway:** gate a bonded plan's job funding on its terms ([cc532aa](https://github.com/LamaSu/physical-capability-cloud/commit/cc532aa904217a6b11f32e7cb2ea04a6ed2fda9f))
* **contracts:** add VNextOperatorBondVault, operator collateral for V-next units ([3972ea0](https://github.com/LamaSu/physical-capability-cloud/commit/3972ea06fbedf9100b27b73400194d2080fe272e))
* **contracts:** add VNextOperatorBondVault, operator collateral for V-next units ([fcff058](https://github.com/LamaSu/physical-capability-cloud/commit/fcff05846f622a1f7eda5cf6b130b5c5fc276d7b))
* **dashboard:** /fund checks the order, then funds it from the buyer's own wallet (N293-2) ([362c325](https://github.com/LamaSu/physical-capability-cloud/commit/362c325e0cc3bffb23bcb7147f5bd05998e384e3))
* **dashboard:** /fund checks the order, then funds it from the buyer's own wallet (N293-2) ([7c50b19](https://github.com/LamaSu/physical-capability-cloud/commit/7c50b19ce8d43371fa52a98d5759ac76c8ecfeb7))
* **dashboard:** add the spec catalog, its sources and its checks ([75ae4a6](https://github.com/LamaSu/physical-capability-cloud/commit/75ae4a69616e84c50d85ddd8f972cbb702482731))
* **dashboard:** add the spec catalog, its sources and its checks ([8cd8453](https://github.com/LamaSu/physical-capability-cloud/commit/8cd8453e0fc4737bbc1fb3ea6bdde02d885a1870))
* **dashboard:** add the spec index page and serve the catalog as JSON ([edb6c57](https://github.com/LamaSu/physical-capability-cloud/commit/edb6c57f19562f8cdf9528b80c16680ef98ba99e))
* **dashboard:** add the spec index page and serve the catalog as JSON ([ee8eb24](https://github.com/LamaSu/physical-capability-cloud/commit/ee8eb24baea82a239626bbb90de52e64cd1bf4dd))
* **dashboard:** open the sign-in page with two doors ([b783e6f](https://github.com/LamaSu/physical-capability-cloud/commit/b783e6f777f333bc738b7223ca430d9984465709))
* **dashboard:** put the tool animation on the sign-in page ([b6fecae](https://github.com/LamaSu/physical-capability-cloud/commit/b6fecaeaf42e292c1ee3b8faef2f21896df49da2))
* **dashboard:** read-only /fund/:jobId funding page (N293-1, S3.2) ([01d91f4](https://github.com/LamaSu/physical-capability-cloud/commit/01d91f484273091939f1aefd2e7e24fb0b72ef73))
* **dashboard:** read-only /fund/:jobId funding page (N293-1) ([8cd5913](https://github.com/LamaSu/physical-capability-cloud/commit/8cd591341cb8c412dc3b2c8ec4922d6e0a6359b0))
* **dashboard:** site-served fonts and a two-door sign-in page ([c43e591](https://github.com/LamaSu/physical-capability-cloud/commit/c43e591f5c9101befebc9c909e04bd4551ea382c))
* **dashboard:** the runtime empty-state lines are marked ephemeral ([2ce4e7d](https://github.com/LamaSu/physical-capability-cloud/commit/2ce4e7d7a6afa62e8bcc25181e202f70bd5a7775))
* **dashboard:** the runtime empty-state lines are marked ephemeral ([c1f8f91](https://github.com/LamaSu/physical-capability-cloud/commit/c1f8f910f424b337205171f0c799dde247331140))
* **economics:** bind checks IP licenses against the server's anchors (CP-1) ([0293dd8](https://github.com/LamaSu/physical-capability-cloud/commit/0293dd8f93ae94920b058f96253927c19c8b4405))
* **economics:** bind checks IP licenses against the server's anchors (CP-1) ([941ddc7](https://github.com/LamaSu/physical-capability-cloud/commit/941ddc7cdfcabbe48897d0770b5c127d1725b5ba))
* **gateway,spec,contracts:** N266 P1 run 1: settlement re-check kit data and per-unit deployment identity ([f88c7de](https://github.com/LamaSu/physical-capability-cloud/commit/f88c7deecb94c19883b1860e4e62126e6231c3b6))
* **gateway:** bind kernel capabilities to Capability Kits on master's owner proof, and list a kit's live hosts (kits K3) ([3a63aca](https://github.com/LamaSu/physical-capability-cloud/commit/3a63aca6f2587b918051c7b34d2cb7e786bdd37f))
* **gateway:** feature switches, the server side (N400-A, run 1) ([df39f31](https://github.com/LamaSu/physical-capability-cloud/commit/df39f3166c6166f0063566b93b302025cfa667d6))
* **gateway:** feature switches, the server side (N400-A) ([c77eb25](https://github.com/LamaSu/physical-capability-cloud/commit/c77eb25d53d2699e5f569738f995936035a25b2d))
* **gateway:** N145 NS-2: buyer-funding verifier, sweep and production funding store; gateway-key paths refuse buyer-funded escrows ([00195de](https://github.com/LamaSu/physical-capability-cloud/commit/00195de8a3f9b37a77dfb445443832bdbfe08e4a))
* **gateway:** N145 NS-3 Part A, the buyer-funded V-next prepare ([cf3ee78](https://github.com/LamaSu/physical-capability-cloud/commit/cf3ee78731cff46bb0c6302b9206947b71171b75))
* **gateway:** N145 NS-3 Part B, the buyer and operator prepare routes ([bee41d7](https://github.com/LamaSu/physical-capability-cloud/commit/bee41d7a62201dc16092e65a9dc20806a008756e))
* **gateway:** N145 NS-3, the buyer-funded V-next prepare and its routes ([ab84b4a](https://github.com/LamaSu/physical-capability-cloud/commit/ab84b4aa47c0a31cc28876d07e39a5045c2cf95e))
* **gateway:** N268-4: GET /api/jobs/:jobId/funding, the buyer's funding-status read ([cb6e90b](https://github.com/LamaSu/physical-capability-cloud/commit/cb6e90bc3ceded069e97ecad73aad024308fd964))
* **gateway:** N297: a closed-window funding record keeps reading verified, on its recorded deployment only ([e5c10ef](https://github.com/LamaSu/physical-capability-cloud/commit/e5c10eff6588fe5e6947f5b4734a84b73705bfd2))
* **gateway:** N297: a closed-window funding record keeps reading verified, on its recorded deployment only ([5e229e7](https://github.com/LamaSu/physical-capability-cloud/commit/5e229e78c5b4885242f7f1490b9b392a491ac7b4))
* **gateway:** public kit reads with a verified per-process index ([539894f](https://github.com/LamaSu/physical-capability-cloud/commit/539894ff2f886887bff377d4f7ca18daa1f740cb))
* **gateway:** the classic MCP App views mark their status line ephemeral ([6b89e5c](https://github.com/LamaSu/physical-capability-cloud/commit/6b89e5c2aa9a115fa006bc46f82fe3a2b6c66228))
* **gateway:** the classic MCP App views mark their status line ephemeral ([843f426](https://github.com/LamaSu/physical-capability-cloud/commit/843f42615c2fed29a4d8ac8016954635a6232cae))
* **gateway:** the private-beta signup stores less, and error reports never carry request bodies ([671c705](https://github.com/LamaSu/physical-capability-cloud/commit/671c705836c12d8412bf0ac6fc835d1c5d23fd1f))
* **gateway:** the private-beta signup stores less, and error reports never carry request bodies ([f61e786](https://github.com/LamaSu/physical-capability-cloud/commit/f61e786f4b8ac399d86a48e42ba39da70a6fa17a))
* **gateway:** tool catalog entries survive a restart, with caps and owners ([c60df8f](https://github.com/LamaSu/physical-capability-cloud/commit/c60df8f67091fea3645da762fb8b35786ccaeb13))
* **gateway:** tool catalog entries survive a restart, with caps and owners ([2a0153b](https://github.com/LamaSu/physical-capability-cloud/commit/2a0153b9aa3d7cb147be48660d0381bb1e02f789))
* **genui:** containers and the /a/ shell carry a provenance class ([7102b58](https://github.com/LamaSu/physical-capability-cloud/commit/7102b58c18385e2e46dfb3d0f7870d4cf0313821))
* **genui:** containers and the /a/ shell carry a provenance class ([eb1cb65](https://github.com/LamaSu/physical-capability-cloud/commit/eb1cb6595daf4efc8a9f90133e445640252ef3c6))
* **kernel:** send JobRunner's machine commands through a run gate ([b70afd2](https://github.com/LamaSu/physical-capability-cloud/commit/b70afd23e77eef61440380d04513bdc8c3548e21))
* **kernel:** send JobRunner's machine commands through a run gate ([667bc08](https://github.com/LamaSu/physical-capability-cloud/commit/667bc084c012a26f2e368703bb14a0a409ab6163))
* **mcp-server:** stdio buyer sign-in, sign-out and order status (N268-5) (Sol) ([340a8dc](https://github.com/LamaSu/physical-capability-cloud/commit/340a8dc1bc29587c4301133007ddf46c893d165b))
* **mcp-server:** stdio buyer sign-in, sign-out and order status (N268-5) (Sol) ([05527d9](https://github.com/LamaSu/physical-capability-cloud/commit/05527d9e9662b405e7f9d18189e53a26a6dfcb66))
* **onboard-kit:** check configs by the gateway's rules and add the CLI frame ([580b037](https://github.com/LamaSu/physical-capability-cloud/commit/580b037745cd217b0c46580ce24e9bc78918decb))
* **onboard-kit:** check configs by the gateway's rules and add the CLI frame ([0dd0bc5](https://github.com/LamaSu/physical-capability-cloud/commit/0dd0bc5225a74ee1498d04bb9dd7b039be904be7))
* **onboard-kit:** run the generated adapters from the scaffolded agent ([5d6c5fd](https://github.com/LamaSu/physical-capability-cloud/commit/5d6c5fd888b82ef5ee90f71454cd308010d5c86c))
* **onboard-kit:** run the generated adapters from the scaffolded agent ([a828d8f](https://github.com/LamaSu/physical-capability-cloud/commit/a828d8f9178bbb3b6a0e5ea9002b1296deeb82f4))
* **pcc-node:** merge the runtime spawn guard into master ([e980ac7](https://github.com/LamaSu/physical-capability-cloud/commit/e980ac76dbecba840d5c2c7dc84833bf8ac0b688))
* **pcc-node:** prove the node key with the gateway's registration challenge ([1bf2089](https://github.com/LamaSu/physical-capability-cloud/commit/1bf20892520a22071991571a3987bebc81d74ed0))
* **pcc-node:** run the pcc-node command through a guarded entry (N121) ([35c2efc](https://github.com/LamaSu/physical-capability-cloud/commit/35c2efcac31d9849c86efeb571af00e1191e9185))
* **pcc-node:** show the gateway's paused reply (N400-C4, run 1) ([a0de0ba](https://github.com/LamaSu/physical-capability-cloud/commit/a0de0bae9880644f983e12ae21da43a4befd88d8))
* **pcc-node:** show the gateway's paused reply (N400-C4) ([4212785](https://github.com/LamaSu/physical-capability-cloud/commit/4212785f20ce8cebb564d257bc8a2ae34e848eff))
* **pcc-node:** the operating loop runs a claimed job through typed, envelope-checked, gated steps (ADK item 12, loop half) ([8a6d82f](https://github.com/LamaSu/physical-capability-cloud/commit/8a6d82f4ee76243cf59c9da40fb7cc5dfed2e76a))
* **print-host:** a funding client that claims only on verified funding (CODE [#41](https://github.com/LamaSu/physical-capability-cloud/issues/41)) ([5bb65a4](https://github.com/LamaSu/physical-capability-cloud/commit/5bb65a4a91719953b50ba9245b958afe6726a4d6))
* **readmodels:** count only mainnet escrow rows in money totals ([3d093c9](https://github.com/LamaSu/physical-capability-cloud/commit/3d093c97c26a70798ae5dc4d4849759cb5097a69))
* **readmodels:** count only mainnet escrow rows in money totals ([61928af](https://github.com/LamaSu/physical-capability-cloud/commit/61928afca3136f6a0a31f970fe5fcca8dc06b6d0))
* **reputation:** read-only reputation profile for a kernel or agent ([59c7411](https://github.com/LamaSu/physical-capability-cloud/commit/59c74119d2ca2ec5d45274e1b6526cf35b6383d8))
* **reputation:** read-only reputation profile for a kernel or agent ([3d89cb4](https://github.com/LamaSu/physical-capability-cloud/commit/3d89cb4826c20487fcaf52e3bd1b864442503f04))
* **spec,contracts:** compile operator bond terms and check them before funding ([b2b4ad4](https://github.com/LamaSu/physical-capability-cloud/commit/b2b4ad4116865b46a19e5342e06b8282531ab803))
* **spec,contracts:** compile operator bond terms and check them before funding ([e691666](https://github.com/LamaSu/physical-capability-cloud/commit/e691666b6dfe3c630aac2dfd983c4b5cee025670))
* **spec,contracts:** N266 P1 run 2: pcc-settlement-recheck replay CLI, run from a clone ([eb04771](https://github.com/LamaSu/physical-capability-cloud/commit/eb047718f8096b46dbcbe51a7c0cf3f405e52afd))
* **spec,gateway:** one payout address per operator, and bindDeal checks the policy subject (CP-1, N447) ([66501fc](https://github.com/LamaSu/physical-capability-cloud/commit/66501fc0e138230ebed75685851aca9ba6cfedb1))
* **spec,gateway:** one payout address per operator, and bindDeal checks the policy subject (CP-1, N447) ([869f0a5](https://github.com/LamaSu/physical-capability-cloud/commit/869f0a5f91f6ee50d98c6137c3f3275925cfc74a))
* **spec:** add buyer intervention types and the declaration check ([6bb7557](https://github.com/LamaSu/physical-capability-cloud/commit/6bb7557bec669387ada8321cc0080997e90626a1))
* **spec:** add illustrative economics fixtures re-derived by the compiler ([1bfab58](https://github.com/LamaSu/physical-capability-cloud/commit/1bfab582b8848b56a6bf458237c07bd41bcae348))
* **spec:** add illustrative economics fixtures re-derived by the compiler ([779c4e4](https://github.com/LamaSu/physical-capability-cloud/commit/779c4e4005228aeacdce1ec371a38ce45e1ae37a))
* **spec:** add the ChallengeDescriptor v0 type and schema ([88ba155](https://github.com/LamaSu/physical-capability-cloud/commit/88ba155714ab76ecd0280747fdd4b9a1c6f9408a))
* **spec:** add the ChallengeDescriptor v0 type and schema ([845f3de](https://github.com/LamaSu/physical-capability-cloud/commit/845f3de2080d7bed96e1cde529995dc796b7fbc4))
* **spec:** buyer reclaim for V-next escrows (N268-2) (Sol) ([8fb2a31](https://github.com/LamaSu/physical-capability-cloud/commit/8fb2a3129db5346dedd9b3c84bcfe97dafea5cb3))
* **spec:** buyer reclaim for V-next escrows (N268-2) (Sol) ([ff087ea](https://github.com/LamaSu/physical-capability-cloud/commit/ff087ea3835c771c53ab9d5afb5be93557f72c03))
* **spec:** contract intake questions for people offering machines ([d694bcb](https://github.com/LamaSu/physical-capability-cloud/commit/d694bcb3aa469bbf9184509dfca8c7e8acc29f5c))
* **spec:** contract intake questions for people offering machines ([2adcf84](https://github.com/LamaSu/physical-capability-cloud/commit/2adcf8401e4aeed1575799421f66fed01a87ce98))
* **spec:** CSD resolve refuses a profile that widens its base (N542) ([83c43d8](https://github.com/LamaSu/physical-capability-cloud/commit/83c43d82fbf4c5cf96cca7ea5063ce8c755a829c))
* **spec:** move the discovery quote's registered-price rule into @pcc/spec (N281 PR-B) (Sol) ([5a81ae3](https://github.com/LamaSu/physical-capability-cloud/commit/5a81ae327909ce6dcaef036aa7ea22429472f86e))
* **spec:** move the discovery quote's registered-price rule into @pcc/spec (N281 PR-B) (Sol) ([2b074fa](https://github.com/LamaSu/physical-capability-cloud/commit/2b074fa22279c0bc9a56825084cdee0c29d862db))
* **spec:** N145 NS-5: the buyer's SDK creates the V-next clone, builds in the Base Sepolia factory, and pins NS-3's v1 identity with a golden payload (Sol) ([8eae191](https://github.com/LamaSu/physical-capability-cloud/commit/8eae191d49031447d5d77af5d7a78c9deda98ad1))
* **spec:** name and email optional in setup questions ([b658315](https://github.com/LamaSu/physical-capability-cloud/commit/b658315d629ab11201d53a862e186e8e2c5ae34a))
* **spec:** name and email optional in setup questions ([12e63f5](https://github.com/LamaSu/physical-capability-cloud/commit/12e63f5a36aac9cafd8d0c20cee49ff4f4cfd5f1))
* **spec:** run the funding send path where Node's Proxy check is missing ([0c61a74](https://github.com/LamaSu/physical-capability-cloud/commit/0c61a74e161c71b47f4afc4ef8283db5d71b4d48))
* **spec:** run the funding send path where Node's Proxy check is missing ([8049720](https://github.com/LamaSu/physical-capability-cloud/commit/8049720255b622f04b2ba756f4129b4a4a5ba202))
* **spec:** vocabulary v3, receipt.kernel_signed drops its ident.registered_key dependency, so the production gate admits document-print-leg tier 1 (S3) ([16b05ad](https://github.com/LamaSu/physical-capability-cloud/commit/16b05ad27d49e7401fd9a0d6d9953ac98c2a974f))
* **spec:** vocabulary v3, receipt.kernel_signed drops its ident.registered_key dependency, so the production gate admits document-print-leg tier 1 (S3) ([501dfc9](https://github.com/LamaSu/physical-capability-cloud/commit/501dfc9e919f987855961f8758cf9c718babcaf9))


### Bug Fixes

* **adk:** HTTP, sensor and camera examples follow the kernel's adapter contract ([d341064](https://github.com/LamaSu/physical-capability-cloud/commit/d341064c6dfbf0b7cb24e4aeaee1e5cbaaa39794))
* **adk:** HTTP, sensor and camera examples follow the kernel's adapter contract ([6f415fe](https://github.com/LamaSu/physical-capability-cloud/commit/6f415fe71e651619ce3b2b022d3e6677a379ce76))
* **adk:** the HTTP example reads device status on every poll ([3c29005](https://github.com/LamaSu/physical-capability-cloud/commit/3c2900551e5684c288fabe9c0c5a0efe86dafc2e))
* **adk:** the HTTP example reads device status on every poll ([34a677d](https://github.com/LamaSu/physical-capability-cloud/commit/34a677d338da9e968abd1a8dd93a93fe7c2fc0e5))
* **agent-pack:** 2.19.8: the generic pack lists no admin-only tool ([deb75f2](https://github.com/LamaSu/physical-capability-cloud/commit/deb75f2181c1b16b52a2c74400ff85975e46f314))
* **agent-pack:** 2.19.8: the generic pack lists no admin-only tool ([0148761](https://github.com/LamaSu/physical-capability-cloud/commit/0148761ff09a6233fd7cfaaf2ce638c07764af55))
* **agent-pack:** criterion 12's public claims say what PCC does today, and the courier offer waits for the driver's price (N235 + N240 adk part) (Sol) ([7a88fd0](https://github.com/LamaSu/physical-capability-cloud/commit/7a88fd021575baf70aed296359deb57caf2296b6))
* **agent-pack:** install pcc-node from one pinned commit ([8cd0524](https://github.com/LamaSu/physical-capability-cloud/commit/8cd0524a3ed289d3b306b8b8e12d09665d75d4f5))
* **agent-support,dashboard:** identify step names only accepted adapters ([87a99ee](https://github.com/LamaSu/physical-capability-cloud/commit/87a99ee07b739de1cc09a85b2517970458da0233))
* **agent-support,dashboard:** identify step names only accepted adapters ([4962d85](https://github.com/LamaSu/physical-capability-cloud/commit/4962d85cd648aa2f603a774b969783278b85df5d))
* **agent-support:** clean the photo tool's names and give a 413 its own reason ([2306a67](https://github.com/LamaSu/physical-capability-cloud/commit/2306a67b23fa8f397356e8fc2b31ca501d9a4b84))
* **agent-support:** clean the photo tool's names and give a 413 its own reason ([d932927](https://github.com/LamaSu/physical-capability-cloud/commit/d932927e3330ba96ab5c1fadd1b555556af3194f))
* **agent-support:** identify a machine photo through the gateway's served route ([6d077f4](https://github.com/LamaSu/physical-capability-cloud/commit/6d077f407782e580ae31c74ae597d7bfc6fac9b0))
* **agent-support:** identify a machine photo through the gateway's served route ([54e7795](https://github.com/LamaSu/physical-capability-cloud/commit/54e7795363002280165b9882aa34843560afc8e2))
* **commentary:** show the gateway's pause to a paused viewer (N400-C1 fix 1) ([48804db](https://github.com/LamaSu/physical-capability-cloud/commit/48804db1444daddad6f6e20f7523a14ef9408b58))
* **contracts:** refuse the bond vault's own address as a transfer recipient ([0696e44](https://github.com/LamaSu/physical-capability-cloud/commit/0696e4433bcac67d50c9fd33ad3256bdecca8575))
* **copy:** build-contract, settlement, IP and test-job copy say what the routes do ([ce8f5bb](https://github.com/LamaSu/physical-capability-cloud/commit/ce8f5bb356ad14f9d395a0249a8de4e1020d52bd))
* **copy:** build-contract, settlement, IP and test-job copy say what the routes do ([361f282](https://github.com/LamaSu/physical-capability-cloud/commit/361f28211ad91e2f030add413de9fa3e83c1a5e4))
* **copy:** register_and_test requests the test job only after registration succeeds, and says so ([64e4dac](https://github.com/LamaSu/physical-capability-cloud/commit/64e4dac861e45546fd7ede33137ee7af2366199d))
* **copy:** the setup agent's register-and-test tool says where the gateway runs its test job ([2566706](https://github.com/LamaSu/physical-capability-cloud/commit/25667061a03c12d035dbcaf23ccd78e1212e9c35))
* **copy:** the test-job reply, the pcc-node daemon and llms.txt's test-job step claim no more than the code does ([2864b7c](https://github.com/LamaSu/physical-capability-cloud/commit/2864b7c785dea84eb3e78563568923789647b436))
* **dashboard,ui:** Dashboard nav item opens /dashboard; label the sidebar nav ([f9a7e10](https://github.com/LamaSu/physical-capability-cloud/commit/f9a7e10c730c16beda6c73d34c358a00de053493))
* **dashboard,ui:** Dashboard nav item opens /dashboard; label the sidebar nav ([368e6af](https://github.com/LamaSu/physical-capability-cloud/commit/368e6aff79036d24929fa3350d22fcb1bfb1ef04))
* **dashboard:** /fund absorbs every renewal in a key change's first pass (N293-1 fix4) ([189ab75](https://github.com/LamaSu/physical-capability-cloud/commit/189ab75221d56b04f1f63c9ccfb93a546cf73bfa))
* **dashboard:** /fund ends a key change's own 401 at the remedy (N293-1 fix2) ([b5cf39a](https://github.com/LamaSu/physical-capability-cloud/commit/b5cf39ad5ee9361f1333d197bd178d51537675fe))
* **dashboard:** /fund ends a key change's prepare-read 401 at the remedy (N293-1 fix3) ([82b1b79](https://github.com/LamaSu/physical-capability-cloud/commit/82b1b790608761e4c1db6a84fbadae717e1f6815))
* **dashboard:** /fund recovers on the first sign-in after a reload (N293-1 fix1) ([5550406](https://github.com/LamaSu/physical-capability-cloud/commit/555040675e8d9025e8783cf6a7bebbd48aa87074))
* **dashboard:** a new pizza shop or driver gets jobs and sees them on its dashboard ([30959ea](https://github.com/LamaSu/physical-capability-cloud/commit/30959eac15807bad2d4e9429af76810db37ab47f))
* **dashboard:** a new pizza shop or driver gets jobs and sees them on its dashboard ([fdd63e7](https://github.com/LamaSu/physical-capability-cloud/commit/fdd63e710b923c263df8e7fa2825077a51791796))
* **dashboard:** draw the sign-in arrows and name the copy buttons ([c2ce2d0](https://github.com/LamaSu/physical-capability-cloud/commit/c2ce2d0f23eb70929985434c732e57e3992d4fc3))
* **dashboard:** drop heartbeat availability and counts from /discover ([28c475f](https://github.com/LamaSu/physical-capability-cloud/commit/28c475f7560838b43cfb7dcdb7cb5934a5a13510))
* **dashboard:** empty the served contact address until the role address forwards ([0567bdf](https://github.com/LamaSu/physical-capability-cloud/commit/0567bdfeb30b637b1b89ff7c85a11177c0e66076))
* **dashboard:** empty the served contact address; skip the formsubmit.co copy while it is empty ([597623e](https://github.com/LamaSu/physical-capability-cloud/commit/597623e9f61521d2df6f4a48ee28effe8fb685a8))
* **dashboard:** match the tour to /discover and pin the page in tests ([a86c07b](https://github.com/LamaSu/physical-capability-cloud/commit/a86c07becfd4bf87848bc45887430e0b9057f3ef))
* **dashboard:** N256, the page decides whether a re-sign failed before the mint ([#734](https://github.com/LamaSu/physical-capability-cloud/issues/734) R1') ([54b2ec0](https://github.com/LamaSu/physical-capability-cloud/commit/54b2ec0ec385f904c9ba4264fc52e634d7488ff3))
* **dashboard:** orchestrator and protocol pages say "not available" on a not_available reply instead of showing zeros ([74c03d4](https://github.com/LamaSu/physical-capability-cloud/commit/74c03d4a38f055ad21a8c2e2d36c07e84343b1e5))
* **dashboard:** Orchestrator page renders each display from its own read, never the store ([#708](https://github.com/LamaSu/physical-capability-cloud/issues/708) follow-up O2+O3) ([e4c81df](https://github.com/LamaSu/physical-capability-cloud/commit/e4c81dfbf735df722313fa2063269358e7e4c234))
* **dashboard:** serve the app's fonts from the site itself ([49ab24c](https://github.com/LamaSu/physical-capability-cloud/commit/49ab24c3316f864925d6e3afb6d2d2d7317c606a))
* **dashboard:** setup pages stop claiming a registration and offering a network scan; landing links reach the public chat (N240) ([ea19b27](https://github.com/LamaSu/physical-capability-cloud/commit/ea19b278b37bdc9a1f193b3ab3bb6b7c9335bf1b))
* **dashboard:** setup pages stop claiming a registration and offering a network scan; landing links reach the public chat (N240) ([8f8f2d8](https://github.com/LamaSu/physical-capability-cloud/commit/8f8f2d84d401ec5550c2e1ae0405531c7cde7289))
* **dashboard:** show Command Center job chips and completed count by phase ([ee5fe5e](https://github.com/LamaSu/physical-capability-cloud/commit/ee5fe5e03eb7ad372775581f032c376ca1c07a7c))
* **dashboard:** show the shared execution phase on the Jobs list chips ([3640cf6](https://github.com/LamaSu/physical-capability-cloud/commit/3640cf6e4e32a6e1a4baf9ad5e94ef274a8dd855))
* **dashboard:** show the shared execution phase on the Jobs list chips ([536b8c5](https://github.com/LamaSu/physical-capability-cloud/commit/536b8c554ea796e840a0f9a118bdf5e5b26e7526))
* **dashboard:** skip the formsubmit.co copy while FEEDBACK_EMAIL is empty ([4617a78](https://github.com/LamaSu/physical-capability-cloud/commit/4617a783469c53dbb078a7cf6b1be5eddf44fa15))
* **dashboard:** the demo gate review's fixes: the wizards' API probe, three pins, and the last keyless examples ([8806b78](https://github.com/LamaSu/physical-capability-cloud/commit/8806b78d5c0c8e29636a97aca80720e9873586cf))
* **dashboard:** the demo gate trims its API override, and two pins tighten ([23704b3](https://github.com/LamaSu/physical-capability-cloud/commit/23704b3491e53ed2a00da03fdc9ad27750bedd26))
* **dashboard:** the escrow lists leave out a row they can't read and say so ([cbe4c16](https://github.com/LamaSu/physical-capability-cloud/commit/cbe4c1642a8595762635e482406a736409b2afcc))
* **dashboard:** the Funded Key tab says who holds the key (N217) ([1624dae](https://github.com/LamaSu/physical-capability-cloud/commit/1624dae12c194867178bea0091e4f4cd9ba7172e))
* **dashboard:** the install page decodes photos on more browsers and keeps only the newest pick (N392) ([c1b1b9f](https://github.com/LamaSu/physical-capability-cloud/commit/c1b1b9f236f2e3ca2c7820411e1ded2ee9cb64da))
* **dashboard:** the install page decodes photos on more browsers and keeps only the newest pick (N392) ([dcf740e](https://github.com/LamaSu/physical-capability-cloud/commit/dcf740ede37bb18b8c9ec84b36c958f9390fd3ed))
* **dashboard:** the install page scales a photo before sending it, and stops waiting after 90 seconds (N383) ([04d6806](https://github.com/LamaSu/physical-capability-cloud/commit/04d6806d53450ae5bfc6f9e54c3bfd1e8eda4520))
* **dashboard:** the install page scales a photo before sending it, and stops waiting after 90 seconds (N383) ([a140140](https://github.com/LamaSu/physical-capability-cloud/commit/a140140d65edddfa49437001d4fdb2af9afae622))
* **dashboard:** the onboarding tour and the login page say only what is true ([de349c0](https://github.com/LamaSu/physical-capability-cloud/commit/de349c036367fcbee9e519a5187ad70230e97700))
* **dashboard:** the onboarding wizards say their policy isn't saved ([17053a1](https://github.com/LamaSu/physical-capability-cloud/commit/17053a1eda9e740de40187e41fd592645950148e))
* **dashboard:** the onboarding wizards say their policy isn't saved, instead of calling a route that doesn't exist ([c8b9553](https://github.com/LamaSu/physical-capability-cloud/commit/c8b9553c43c4ea45813c32f067b5b31f8d8fd34d))
* **dashboard:** the Orchestrator page renders each display from its own read, never the store ([#708](https://github.com/LamaSu/physical-capability-cloud/issues/708) follow-up O2+O3) ([e468dbf](https://github.com/LamaSu/physical-capability-cloud/commit/e468dbf1feb686e258e3ac90ad600ba6a1b83fa5))
* **dashboard:** the pizza demo drops its fee leg, so its payouts add up to the release ([0d57299](https://github.com/LamaSu/physical-capability-cloud/commit/0d5729940d6167a676e0ffcf89e3e4a6a2c35785))
* **dashboard:** the pizza demo drops its fee leg, so its payouts add up to the release ([6bcda40](https://github.com/LamaSu/physical-capability-cloud/commit/6bcda409bfbaef742b3f3502c6480513642481be))
* **dashboard:** the pizza demo pages and agent documents check whether the demo is on ([f5942a4](https://github.com/LamaSu/physical-capability-cloud/commit/f5942a43722f019bddf99f01af1814aee6f1c9fc))
* **dashboard:** the pizza demo pages and agent documents check whether the demo is on ([58bfeb3](https://github.com/LamaSu/physical-capability-cloud/commit/58bfeb386f23d7209f53a60d31f7ff44b61f2457))
* **dashboard:** the served pages and agent files drop their fee, treasury and nesting copy ([7441f87](https://github.com/LamaSu/physical-capability-cloud/commit/7441f870f97923d055c9ddd066f67265edb9fbb3))
* **dashboard:** the served pages and agent files drop their fee, treasury and nesting copy ([ec3d16b](https://github.com/LamaSu/physical-capability-cloud/commit/ec3d16b186cf69a5ac2e39e2b4e07ecc6ce71461))
* **dashboard:** the static landing page's offer link reaches the public chat, and the setup tests close four gaps (N240) ([4af7c6d](https://github.com/LamaSu/physical-capability-cloud/commit/4af7c6dbd1b52a3991b39b4f2f76238fb7f93991))
* **dashboard:** W4c, /wallets and /link offer "Sign in again" after a reload (N159) ([bd036e4](https://github.com/LamaSu/physical-capability-cloud/commit/bd036e4bebe0b292d8cc46111b20970a299ba413))
* **demo:** a seeded pizza shop gets its jobs on its seeded slug ([b455279](https://github.com/LamaSu/physical-capability-cloud/commit/b455279c1a521453cfa667c62f6b390f98fd0e8a))
* **demo:** the demo pages escape the values they render ([59672eb](https://github.com/LamaSu/physical-capability-cloud/commit/59672eb44f9d611bbf75411436ba76f90b804afc))
* **demo:** the pizza demo pages escape the values they render ([53372b5](https://github.com/LamaSu/physical-capability-cloud/commit/53372b54fc7553a7ccabbfea9faa9752c0469a47))
* **demo:** two more pages escape the values they render ([c7bebba](https://github.com/LamaSu/physical-capability-cloud/commit/c7bebba8adca193876bb489ff1105afd8c5b93eb))
* **fiat-ramp:** mock mode builds no live payment link ([7d80da0](https://github.com/LamaSu/physical-capability-cloud/commit/7d80da056df5c3b984ec19ca112a4a6579ef7ea2))
* **fiat-ramp:** mock mode builds no live payment link ([f494d17](https://github.com/LamaSu/physical-capability-cloud/commit/f494d1720658ef8f165cb0bf310b9ffd33a6a850))
* **gateway,dashboard:** 404 for a missing registration's detail, 410 for a deleted one at prove and reject ([184b436](https://github.com/LamaSu/physical-capability-cloud/commit/184b436cec795e720e778a93db4342513cb5ec95))
* **gateway,dashboard:** 404 for a missing registration's detail, 410 for a deleted one at prove and reject ([897d840](https://github.com/LamaSu/physical-capability-cloud/commit/897d840eb9f57f43aaab371bd42effe9b9fb0201))
* **gateway:** /summit sends only what a person submits (N536) ([04a1be3](https://github.com/LamaSu/physical-capability-cloud/commit/04a1be3ce11478f5840423fbed2915cde869ca71))
* **gateway:** a settlement state string is one digit ([35607ef](https://github.com/LamaSu/physical-capability-cloud/commit/35607ef9859dff93ddf2567ab6e846b67d300c8b))
* **gateway:** a settlement state string is one digit ([ac2937c](https://github.com/LamaSu/physical-capability-cloud/commit/ac2937c5f73a04f9de6e0e1807369a908fe9a8d6))
* **gateway:** admins only on the nine analytics reads, and from and to as YYYY-MM-DD days ([e6e9790](https://github.com/LamaSu/physical-capability-cloud/commit/e6e9790cf77ce2c212f80590037770d1ef447859))
* **gateway:** admins only on the nine analytics reads, and from and to as YYYY-MM-DD days ([8b6881c](https://github.com/LamaSu/physical-capability-cloud/commit/8b6881ce41c707017bd2955f5a02bf62c048c2f5))
* **gateway:** answer an over-limit body with 413 ([938980b](https://github.com/LamaSu/physical-capability-cloud/commit/938980b37fc9b1d3db12ef7294900194af8a800e))
* **gateway:** answer an over-limit body with 413 ([a772e00](https://github.com/LamaSu/physical-capability-cloud/commit/a772e00559e30652053112b2582c4535fbd88564))
* **gateway:** answer the 501 refusal with the caught value's own message, and pin the review's cells (N10b-r r3) ([be09fde](https://github.com/LamaSu/physical-capability-cloud/commit/be09fde700cc0c10835016c13558086c7affb686))
* **gateway:** beta signup requests send nothing to Sentry, and refused admin requests reply once ([13cf421](https://github.com/LamaSu/physical-capability-cloud/commit/13cf4219a840b5b595fa88c34f04eacff8b2b60a))
* **gateway:** bound device identification's model calls per process ([5f0a838](https://github.com/LamaSu/physical-capability-cloud/commit/5f0a838361f54d7337bbae0f3653bcc3da52901a))
* **gateway:** bound device identification's model calls per process ([7dfede0](https://github.com/LamaSu/physical-capability-cloud/commit/7dfede04adb6a7d08daafbae3899d4e5737ff8f8))
* **gateway:** drive a job's escrow only after the escrow drive gate answers ([2c9cce5](https://github.com/LamaSu/physical-capability-cloud/commit/2c9cce540f81faf552b7c6bfdf0afa6a0841ff11))
* **gateway:** drive a job's escrow only after the escrow drive gate answers ([5218fdc](https://github.com/LamaSu/physical-capability-cloud/commit/5218fdcc1d2947448a921cee50b6f7743290d858))
* **gateway:** gate the onboarding chat's tools, transcript reads, ids, model and rate ([22a2b7b](https://github.com/LamaSu/physical-capability-cloud/commit/22a2b7bf327636ce6bc067fecd62d917c40b346e))
* **gateway:** gate the onboarding chat's tools, transcript reads, ids, model and rate ([3584706](https://github.com/LamaSu/physical-capability-cloud/commit/3584706d52be829c528736a470254837e47b2c55))
* **gateway:** log the IP routes' store failures on the server (N10a-r review N2) ([0091c30](https://github.com/LamaSu/physical-capability-cloud/commit/0091c30909e89354bbbbdeb972bac8437aab3234))
* **gateway:** make GET /api/agents/live/conversations and /messages admin-only ([4081aa3](https://github.com/LamaSu/physical-capability-cloud/commit/4081aa3741f7a7ea8cefd9a6d0219d9bc5b75859))
* **gateway:** make GET /api/agents/live/conversations and /messages admin-only ([9ba5489](https://github.com/LamaSu/physical-capability-cloud/commit/9ba54893faeb46d601c9e7a53cbb3b1aac73d635))
* **gateway:** make GET /api/telemetry/system admin-only ([74d2ce7](https://github.com/LamaSu/physical-capability-cloud/commit/74d2ce726690767f6bc05fb56913f5fc5dcb1ad0))
* **gateway:** make GET /api/telemetry/system admin-only ([0b21da5](https://github.com/LamaSu/physical-capability-cloud/commit/0b21da5e6e4a705edf7ee4762a608d5ddb8d10b4))
* **gateway:** make onboard approve, reject and activate admin-only ([dc56a7a](https://github.com/LamaSu/physical-capability-cloud/commit/dc56a7a06ef4b17042aeeac44a8a0c3a3a616d3f))
* **gateway:** make onboard approve, reject and activate admin-only ([10c8df4](https://github.com/LamaSu/physical-capability-cloud/commit/10c8df4038f92e3b9610a61343584ba4d3072329))
* **gateway:** N145 NS-3 r2, the review fixes on the buyer prepare ([a8792b6](https://github.com/LamaSu/physical-capability-cloud/commit/a8792b69455e27fc9f0ea3bc81f721bad00a69c7))
* **gateway:** N266-E4: align settlement money fields with escrow witnesses ([9770e5c](https://github.com/LamaSu/physical-capability-cloud/commit/9770e5cdd0c1d09987f2eab0a9f3b07fd936de16))
* **gateway:** N266-E4: align settlement money fields with escrow witnesses ([9b3c838](https://github.com/LamaSu/physical-capability-cloud/commit/9b3c838a73d3c3260407c11c36427db91ef4c9b5))
* **gateway:** N267 PR-1: production never runs the in-process kernel on the test key (with N291, N292) ([286f96a](https://github.com/LamaSu/physical-capability-cloud/commit/286f96a05c8002f1dda884e815de6ecae03d559a))
* **gateway:** N314-B ([8301c3b](https://github.com/LamaSu/physical-capability-cloud/commit/8301c3bc533389ce8d3998ba7c7d36350ca673f6))
* **gateway:** N314-B: dev registration routes are off in production unless PCC_DEMOS_ENABLED=true ([29bc791](https://github.com/LamaSu/physical-capability-cloud/commit/29bc7910f694030298d0353c239cc1a54590f667))
* **gateway:** N321-a: neutral escrow-write refusal wording and a string-only evidence hash (Sol) ([d287ca0](https://github.com/LamaSu/physical-capability-cloud/commit/d287ca04cfa37b06d27eebfa699e0eb9f5833569))
* **gateway:** N321-a: the escrow chain routes check the caller, the escrow and the submitted value ([1057a4c](https://github.com/LamaSu/physical-capability-cloud/commit/1057a4ccfce03c8f87c97e22716eb056451b55bb))
* **gateway:** N321-a: the escrow chain routes check the caller, the escrow and the submitted value (Sol) ([a8793c5](https://github.com/LamaSu/physical-capability-cloud/commit/a8793c50dc506a7f0dab929eb7fd1d54031ed728))
* **gateway:** N322: the job-complete and resume-settlement routes accept only the job's parties ([c10a778](https://github.com/LamaSu/physical-capability-cloud/commit/c10a778638e64da3f246425d4a780e0a79232bd2))
* **gateway:** N322: the job-complete and resume-settlement routes accept only the job's parties (Sol) ([bf126dc](https://github.com/LamaSu/physical-capability-cloud/commit/bf126dc0291c749fdab7e2e2ff77e25e19244fc6))
* **gateway:** N323: /complete settles on chain only after the oracle verifies the evidence, and sends the chain's bytes32 digest ([93c5e7f](https://github.com/LamaSu/physical-capability-cloud/commit/93c5e7f49db5ba063131968f8774171c6a058096))
* **gateway:** N323: /complete settles on chain only after the oracle verifies the evidence, and sends the chain's bytes32 digest (Sol) ([4aedcdb](https://github.com/LamaSu/physical-capability-cloud/commit/4aedcdb3329804ef8a0aabec9aee0b5d6acd1437))
* **gateway:** N325: find the buyer-funding block by timestamp, not a 20,000-block look-back (Sol) ([3eec68b](https://github.com/LamaSu/physical-capability-cloud/commit/3eec68b0259af9196200985d4ba6098290b1f9e3))
* **gateway:** N325: find the buyer-funding block by timestamp, not a 20,000-block look-back (Sol) ([8ca85ef](https://github.com/LamaSu/physical-capability-cloud/commit/8ca85ef46ec0a931dc4f8de1075129f4a240a8ce))
* **gateway:** N332: /complete makes one crank drive on a V2 escrow ([d4c4123](https://github.com/LamaSu/physical-capability-cloud/commit/d4c4123b1752ca4e310b763a9928be2f87830e72))
* **gateway:** N332: /complete makes one crank drive on a V2 escrow (Sol) ([1efb9a6](https://github.com/LamaSu/physical-capability-cloud/commit/1efb9a6664f632473a56f38e2fcf275263b129b3))
* **gateway:** N34, demo route families answer 501 not_available unless PCC_DEMO_ROUTES=1; registry stops fabricating (Sol) ([e7c5d1f](https://github.com/LamaSu/physical-capability-cloud/commit/e7c5d1fcf1ba7e9c6a7cc783133313d3028809be))
* **gateway:** non-string IP addresses answer 400, not 500 (N10a-r review N1) ([9dab019](https://github.com/LamaSu/physical-capability-cloud/commit/9dab019dc464e1ae2bf251e38817189f3fec3292))
* **gateway:** offer and courier events, claims and edits check the caller's role ([dd960bd](https://github.com/LamaSu/physical-capability-cloud/commit/dd960bd1f371be86c6732389301fa91acc94d9e2))
* **gateway:** offer and courier events, claims and edits check the caller's role ([bd2757f](https://github.com/LamaSu/physical-capability-cloud/commit/bd2757f1963c23d06756b91b55074d46947d46e3))
* **gateway:** offer reads serve a public view, and the whole offer only to its parties ([434fc66](https://github.com/LamaSu/physical-capability-cloud/commit/434fc6690f88b1ce61187ffa69465b1261a8f9ef))
* **gateway:** offer reads serve a public view, and the whole offer only to its parties ([c7d7bef](https://github.com/LamaSu/physical-capability-cloud/commit/c7d7befb53a662fb517929a6e14b3395456f9239))
* **gateway:** one owner rule for a machine registration's writes and its discoverability ([cb1a85f](https://github.com/LamaSu/physical-capability-cloud/commit/cb1a85fdd429c434cba4b40cac13b01397b4a396))
* **gateway:** one owner rule for a machine registration's writes and its discoverability ([f0251b8](https://github.com/LamaSu/physical-capability-cloud/commit/f0251b888e3200b5a5f8535c6fcd44995ed2c871))
* **gateway:** served capability requests carry requesterEmail and requesterWallet for the admin only ([53fab61](https://github.com/LamaSu/physical-capability-cloud/commit/53fab6104fc26baa96be502203783b7c0cc4f39a))
* **gateway:** served capability requests carry requesterEmail and requesterWallet for the admin only ([8fe914b](https://github.com/LamaSu/physical-capability-cloud/commit/8fe914b7a4416f65d7c81ca68ea8c2567bc1ac2e))
* **gateway:** served offers and courier jobs omit posterDid, postedBy and driverContact ([5a00a96](https://github.com/LamaSu/physical-capability-cloud/commit/5a00a96f2a75eb196067787be26c291e85c09c91))
* **gateway:** served offers and courier jobs omit posterDid, postedBy and driverContact ([654e38b](https://github.com/LamaSu/physical-capability-cloud/commit/654e38b59229b59b894ffa190f30da66e32b6635))
* **gateway:** Story royalty routes refuse honestly; Story replies say simulated (N10b-r) ([7e10963](https://github.com/LamaSu/physical-capability-cloud/commit/7e109630c50ef932a029d1a886d868577798b457))
* **gateway:** Story royalty routes refuse honestly; Story replies say simulated (N10b-r) ([a32a057](https://github.com/LamaSu/physical-capability-cloud/commit/a32a057a42d78b550fa08387e33212c5290f9245))
* **gateway:** the agent context pack lists no admin-only escrow write ([95c002b](https://github.com/LamaSu/physical-capability-cloud/commit/95c002b33206f2033a3cccfc2c1e41ec41c71588))
* **gateway:** the feature switch set entry takes one path segment (N400-A, fix 1) ([433df8b](https://github.com/LamaSu/physical-capability-cloud/commit/433df8b76ab09841cc98abcdd895031bc486fad1))
* **gateway:** the IP write routes act only for the recorded owner (N10a-r) ([ae66ade](https://github.com/LamaSu/physical-capability-cloud/commit/ae66adec97dd5bd057c9cd62c7dbc2b189ede5d9))
* **gateway:** the IP write routes act only for the recorded owner (N10a-r) ([8154416](https://github.com/LamaSu/physical-capability-cloud/commit/8154416908d141326fb90ff3ea56d8b3f0c744d6))
* **gateway:** the whole operator policy for the kernel's owner and the admin, the emergency stop alone for everyone else ([e024a00](https://github.com/LamaSu/physical-capability-cloud/commit/e024a0098e310b3076be468951495c7e332b782e))
* **gateway:** the whole operator policy for the kernel's owner and the admin, the emergency stop alone for everyone else ([7e602c9](https://github.com/LamaSu/physical-capability-cloud/commit/7e602c9f89deda56239c1ff61c813d0c55cdbc0a))
* **gateway:** W5 merge-up (N160) ([1f6d55c](https://github.com/LamaSu/physical-capability-cloud/commit/1f6d55cc279805835e3870979da0621174d05fda))
* **genui:** containers stay attribute-only in the IR view, and an inherited key paints inert ([8d0b48d](https://github.com/LamaSu/physical-capability-cloud/commit/8d0b48d9a56a3f161699d2232edb9cb5b135ce39))
* **hosted-agent:** tests stop writing feedback rows into the repository ([c069d9b](https://github.com/LamaSu/physical-capability-cloud/commit/c069d9bc6c26ae84d8b14624a579d955ec451a33))
* **hosted-agent:** tests stop writing feedback rows into the repository ([2ce47c2](https://github.com/LamaSu/physical-capability-cloud/commit/2ce47c2de19bf6a12aa2e43eee7db348b84f523d))
* **installer:** a pinned pcc-node[crypto] through a venv ladder, only the key asked, the page's vendors only, and --no-start saving pcc-node's own config (N210-A) (Sol) ([5c291fd](https://github.com/LamaSu/physical-capability-cloud/commit/5c291fde0332ea16761df301ab9b4e9e9e266ab6))
* **installer:** ask on the terminal, pass the config as data, make no key request, start the installed node (N209) ([79616f4](https://github.com/LamaSu/physical-capability-cloud/commit/79616f45bbc28371ad571d7b05443a5d45a46210))
* **kernel:** exit non-zero on a fatal kernel-server config error (N267 PR-2) ([7bfc376](https://github.com/LamaSu/physical-capability-cloud/commit/7bfc3764bce8df366a8f7bca055ccfd1632797ea))
* **kernel:** refuse the test-only signer in production (N267 PR-2) (Sol) ([6a0e067](https://github.com/LamaSu/physical-capability-cloud/commit/6a0e067601195973203fdc35f27ab8b10f5a5feb))
* **kernel:** refuse the test-only signer in production (N267 PR-2) (Sol) ([df8cd94](https://github.com/LamaSu/physical-capability-cloud/commit/df8cd94af38e2697d70c31387b3fe893dfd4a8d3))
* **onboard-kit:** bound config reads, name only the wallet setting ([e7735b2](https://github.com/LamaSu/physical-capability-cloud/commit/e7735b2a991e1b1b2ddc077539f653963ad745c3))
* **onboard-kit:** make the generated project type-check against the spec ([671dbc4](https://github.com/LamaSu/physical-capability-cloud/commit/671dbc4ca8aae106abe8e9121cbf0e934eb32ec4))
* **onboard-kit:** make the generated project type-check against the spec ([a38d267](https://github.com/LamaSu/physical-capability-cloud/commit/a38d267a4bcd961b3678ed03ef8801a759ed1d23))
* **onboard-kit:** refuse extra keys and non-finite bounds in parameter overrides ([6208319](https://github.com/LamaSu/physical-capability-cloud/commit/6208319dad4b09f744477762102e444fb3bf4b5a))
* **onboard-kit:** refuse key-shaped wallet names and drop URL userinfo ([abb5500](https://github.com/LamaSu/physical-capability-cloud/commit/abb55008199af49786bd5ab077a9e8937c8ade62))
* **onboard-kit:** refuse key-shaped wallet names and drop URL userinfo ([ab19ed3](https://github.com/LamaSu/physical-capability-cloud/commit/ab19ed34e0c420e59fe58d792163167641771a03))
* **onboard-kit:** run no generated adapter under MOCK_MODE=true ([01adecd](https://github.com/LamaSu/physical-capability-cloud/commit/01adecdac2a58fa507f9ab57ab299bcccafcd011))
* **onboard-kit:** scaffold literals and identifier rules (N303) (Sol) ([3ea7bad](https://github.com/LamaSu/physical-capability-cloud/commit/3ea7bad9e97192e20cf665e22958a52d3b8e6cd1))
* **onboard-kit:** scaffold rules for list values, wallet and API key names (N303) (Sol) ([3852390](https://github.com/LamaSu/physical-capability-cloud/commit/385239047c1e5c4b539babbe3e8398500d19c06b))
* **onboard-kit:** widen the interim API key list and pin the text fallback (N303) (Sol) ([b95a7e7](https://github.com/LamaSu/physical-capability-cloud/commit/b95a7e720f5cb2d887933c987264939c2fe21744))
* **pages:** show a paused feature's own message on the public pages (N400-C1) ([824658a](https://github.com/LamaSu/physical-capability-cloud/commit/824658ab76cd17b3c9fb76c0f79565f43136c8cb))
* **pages:** show a paused feature's own message on the public pages (N400-C1) ([29d2c3a](https://github.com/LamaSu/physical-capability-cloud/commit/29d2c3a0cd49b0c177b09cc89a68415c2618047f))
* **pcc-node:** allow only the platform calls that start no process ([149b028](https://github.com/LamaSu/physical-capability-cloud/commit/149b028a502c1ad269c16c2346c9a1814a0f24c2))
* **pcc-node:** handle failed syncs and deep nesting in registration ([04ae48d](https://github.com/LamaSu/physical-capability-cloud/commit/04ae48d44705921ca1c88fe792263d11b8ef4e41))
* **pcc-node:** keep platform lookups and the off-Linux path from starting processes ([a66ed19](https://github.com/LamaSu/physical-capability-cloud/commit/a66ed19cb45d36ba0c19573aa3ee1bb9282e386a))
* **pcc-node:** test control characters by code point; a stopped provision step keeps its shell (N400-C4, fix 1) ([c7a3fbb](https://github.com/LamaSu/physical-capability-cloud/commit/c7a3fbb21c9de678711cc7494ed0b283c697dd9a))
* pills, test-job and lineage texts say only what runs ([7bdf300](https://github.com/LamaSu/physical-capability-cloud/commit/7bdf30038a01d017b72ec5265f330b5f013efcc2))
* **print-host:** N246 sign-policy takes its reclaim floor from the per-chain window (NS-6 dry run) ([dda767f](https://github.com/LamaSu/physical-capability-cloud/commit/dda767f934e4caa09c8ed0952bfdf9271148cd7d))
* **reputation:** the profile reads the operator's composition record and ignores placeholder rows ([e08159b](https://github.com/LamaSu/physical-capability-cloud/commit/e08159b87565226b7e7b966a9250b08acaf693ba))
* **reputation:** the profile reads the operator's composition record and ignores placeholder rows ([2c8d974](https://github.com/LamaSu/physical-capability-cloud/commit/2c8d974d340ebd9064ae43435364cffa28c6c1a0))
* **scripts:** verify-agent-feedback.mjs refuses to run without an explicit PCC_URL ([81966bd](https://github.com/LamaSu/physical-capability-cloud/commit/81966bd16941af7a28f18b7122e26066b06ec29f))
* **scripts:** verify-agent-feedback.mjs refuses to run without an explicit PCC_URL ([15289b9](https://github.com/LamaSu/physical-capability-cloud/commit/15289b98072c20f945d27633f2709729c999b105))
* served copy claims only what the code does ([d5a54d2](https://github.com/LamaSu/physical-capability-cloud/commit/d5a54d208c323c0b768bd208abb3972777b2ca88))
* served copy claims only what the code does ([0f9ba34](https://github.com/LamaSu/physical-capability-cloud/commit/0f9ba34d7a5e2e390e5097a044fb825fc721c8bc))
* **spec:** 7 csd functions read optional fields as own only (N503 P1) ([d71fc50](https://github.com/LamaSu/physical-capability-cloud/commit/d71fc50d01ed2513420f879acf03e922c35653b0))
* **spec:** 7 csd functions read optional fields as own only (N503 P1) ([f8b7e27](https://github.com/LamaSu/physical-capability-cloud/commit/f8b7e2744cddc3927cdde5f85b616d3f284a5b51))
* **spec:** a hole in a tier's primitives no longer reads a prototype (N508) ([6c31d32](https://github.com/LamaSu/physical-capability-cloud/commit/6c31d32db17b9bdd1f741349cab8a7faf066df25))
* **spec:** check every declaration level and read intervention input once ([a8820ce](https://github.com/LamaSu/physical-capability-cloud/commit/a8820cecdce25ada202404118094f32142ac0074))
* **spec:** check the choices' length before the typed data copies them ([ebfa716](https://github.com/LamaSu/physical-capability-cloud/commit/ebfa716f8a4f5e5ff812278b2a828860b10ad8cf))
* **spec:** copy typed data and judge values from own descriptors ([26311a4](https://github.com/LamaSu/physical-capability-cloud/commit/26311a4b0af2be0a66cbb2f5da99b87d55c9fed3))
* **spec:** correct six lines that still say receipt.kernel_signed depends on ident.registered_key (N403) ([932bfb9](https://github.com/LamaSu/physical-capability-cloud/commit/932bfb9d0d8e343a76fcf59c6bba8399754e849b))
* **spec:** correct the text that still says receipt.kernel_signed depends on ident.registered_key (N403) ([2625e0b](https://github.com/LamaSu/physical-capability-cloud/commit/2625e0b8ce5089dbd3c20449e9a1a2e8886847cb))
* **spec:** evidence reads options as own only (N503 P5) ([57ae89c](https://github.com/LamaSu/physical-capability-cloud/commit/57ae89c80a0c06984e67ec283fbb2318b43c7d83))
* **spec:** evidence reads options as own only (N503 P5) ([bc89f53](https://github.com/LamaSu/physical-capability-cloud/commit/bc89f53064e951afb058830e3302b6085f68e6c0))
* **spec:** funding reads optional option fields as own only (N503 P3) ([45942b1](https://github.com/LamaSu/physical-capability-cloud/commit/45942b11ea62ab841788c5367165469c9a6cf151))
* **spec:** funding reads optional option fields as own only (N503 P3) ([991a490](https://github.com/LamaSu/physical-capability-cloud/commit/991a4908f4baf7f23e26078573e69d4a805104ac))
* **spec:** N266 P1 run 2: review follow-ups F1-F7 ([#754](https://github.com/LamaSu/physical-capability-cloud/issues/754) verdict) ([5ea82fa](https://github.com/LamaSu/physical-capability-cloud/commit/5ea82faa5f6ad146a59b6acc45a33eef5db7ffaf))
* **spec:** N266 P1 run 2: second-round follow-ups G1-G4 ([#754](https://github.com/LamaSu/physical-capability-cloud/issues/754) r2 verdict) ([12fb34d](https://github.com/LamaSu/physical-capability-cloud/commit/12fb34dde7f38f183eb1ea0f23d94d6995a69a79))
* **spec:** the evidence gate and eligibility read only their own options (N405) ([0e6ab93](https://github.com/LamaSu/physical-capability-cloud/commit/0e6ab938e983e9e9cf409c27f0f46d4751fda951))
* **spec:** the evidence gate and eligibility read only their own options (N405) ([2b746b3](https://github.com/LamaSu/physical-capability-cloud/commit/2b746b3a269cb57bef69af6c358075d2e08a6b0e))
* **spec:** the evidence gate reads evidence data only as own properties (N508) ([924474c](https://github.com/LamaSu/physical-capability-cloud/commit/924474c053a833045ee873c9bd30234e1c6c2c50))
* **spec:** the evidence gate reads evidence data only as own properties (N508) ([852d574](https://github.com/LamaSu/physical-capability-cloud/commit/852d574248f59f0395a2a5e042ad692aab94299a))
* **starter:** the provision step removes an earlier reply before its curl, and two cells check every stop (N400-C4, fix 3) ([6911582](https://github.com/LamaSu/physical-capability-cloud/commit/6911582c600a48d5ada6b7c702221e2bfc93d065))
* **starter:** the runbook's blocks also work in a shell that sets noclobber (N444) ([f8af6e1](https://github.com/LamaSu/physical-capability-cloud/commit/f8af6e15b4c32f223b71760bd4fff85031443ba2))
* **starter:** the runbook's blocks also work in a shell that sets noclobber (N444) ([747db8d](https://github.com/LamaSu/physical-capability-cloud/commit/747db8dcd56c93ab9fd47db76ff1324a4979b39f))
* **starter:** the stop read prints CLEAR only after this run's own fetch succeeds (N453) ([72fb2f6](https://github.com/LamaSu/physical-capability-cloud/commit/72fb2f69959feacfb779e171a7beea8356d80a00))
* **starter:** the stop read prints CLEAR only after this run's own fetch succeeds (N453) ([fc8f74a](https://github.com/LamaSu/physical-capability-cloud/commit/fc8f74a2e25550743da2eb3f758d05865e3818e5))
* **starter:** the stop read reads only this run's body, and an unreadable status prints STOPPED (N509) ([1fe0269](https://github.com/LamaSu/physical-capability-cloud/commit/1fe02695a624e978fa140f5f4dd1077163799f4a))
* **starter:** the stop read reads only this run's body, and an unreadable status prints STOPPED (N509) ([1ddfdd4](https://github.com/LamaSu/physical-capability-cloud/commit/1ddfdd41ebc035ef1443a068802720c4087203ad))


### Documentation

* add the identity page ([6a0945d](https://github.com/LamaSu/physical-capability-cloud/commit/6a0945d5370ab37336bcf93089816e0d5b2bc202))
* **adk:** guide to binding machine-native files to a kit ([82ae62f](https://github.com/LamaSu/physical-capability-cloud/commit/82ae62f4edba81dde0114cc1709f0a6e07510acd))
* **adk:** guide to binding machine-native files to a kit ([73f4b65](https://github.com/LamaSu/physical-capability-cloud/commit/73f4b65016a5b9c662abb675ebab78fc2ff8e4fc))
* **adk:** write the ADK's three guides: where to start, adapters, and the user's side ([fbcb2fe](https://github.com/LamaSu/physical-capability-cloud/commit/fbcb2fe0c66d021c9203e1001468ba2b6d9c706a))
* **adk:** write the ADK's three guides: where to start, adapters, and the user's side ([70cf71f](https://github.com/LamaSu/physical-capability-cloud/commit/70cf71fdffc1699ab4a67f4c7d1bec85654aa6c6))
* **agent-pack:** drop posterDid from the JobOffer shape ([035037c](https://github.com/LamaSu/physical-capability-cloud/commit/035037ce0fe43187d52b674c97b6a5f1f6df6eb6))
* **agent-pack:** make idempotencyKey a random per-order token ([ecb84bc](https://github.com/LamaSu/physical-capability-cloud/commit/ecb84bcaa724d3579e57985ca957a074a3ce14bb))
* **agent-pack:** make idempotencyKey a random per-order token ([f92efd5](https://github.com/LamaSu/physical-capability-cloud/commit/f92efd5443050e802f90bc90de9f90f87ad0d496))
* **agent-pack:** re-apply r3 7.2's design-note count line (G3+G7 r3) ([c672bd9](https://github.com/LamaSu/physical-capability-cloud/commit/c672bd9b330ff4ed62c93124a781489d7bbc7811))
* **agent-pack:** say how to replace a kept pcc-node install ([562125c](https://github.com/LamaSu/physical-capability-cloud/commit/562125c7932c12749919e8288eaf7aefc75e0d2e))
* **agent-pack:** say which readers get an offer's requirements whole ([777ce76](https://github.com/LamaSu/physical-capability-cloud/commit/777ce760a919446edb4222c6a7fd74b676235f73))
* apply the review's sentence fixes to the identity page ([1b1efd7](https://github.com/LamaSu/physical-capability-cloud/commit/1b1efd7a7f7f502584511192dcebb492eae917cb))
* **dashboard:** agent instructions say key creation is paused ([844e3cc](https://github.com/LamaSu/physical-capability-cloud/commit/844e3cc7cb78f348e7ba14d88ab6330474ee2f8f))
* **dashboard:** agent instructions say key creation is paused ([0669b2a](https://github.com/LamaSu/physical-capability-cloud/commit/0669b2a17ef7b80941bc201d1e72881317cc3974))
* **dashboard:** explain the verified-run line ([bfd2626](https://github.com/LamaSu/physical-capability-cloud/commit/bfd262612f923fe01c722556e2a595c00586f810))
* **dashboard:** explain the verified-run line ([25a5985](https://github.com/LamaSu/physical-capability-cloud/commit/25a598530d64df50bb27d1ba36413dfea90645ee))
* **dashboard:** say the gateway CSP blocks the formsubmit.co copy ([df3050d](https://github.com/LamaSu/physical-capability-cloud/commit/df3050d7058f81cbc3c7e732c0a8e57386d4cd08))
* **gateway:** N145 NS-3 r2, the paid-scope-activation-terms.ts header ([0eff597](https://github.com/LamaSu/physical-capability-cloud/commit/0eff5973f73e7e8c6bbd8607c312e248759c95ce))
* **genui:** N266-E4 review text fixes F1 and F5 ([7217f86](https://github.com/LamaSu/physical-capability-cloud/commit/7217f8604f6b79249ca791ea57aba3fe490d4b21))
* **genui:** N266-E4b N1, refundReason is null only off the refund path ([53bd230](https://github.com/LamaSu/physical-capability-cloud/commit/53bd2307d72ba0087737f615cc0482c046b6af8d))
* mark six statements on the identity page as adopted 2026-12-08 ([5107cc2](https://github.com/LamaSu/physical-capability-cloud/commit/5107cc2c9062d57c0ef33bd76ede00431d29493d))
* **onboard-kit:** match the guide's examples to the generated project ([1121cee](https://github.com/LamaSu/physical-capability-cloud/commit/1121cee248e961d103975acc23ec5aaa9c95ca4d))
* **onboard-kit:** say the camera captures nothing in a KernelAgent job ([a382e94](https://github.com/LamaSu/physical-capability-cloud/commit/a382e940a3e19356156ea10d3dcc6a2b0571f1d9))
* point six files at the current repository link ([89a3d96](https://github.com/LamaSu/physical-capability-cloud/commit/89a3d963c88beae98b13a640d228a9319a75ef00))
* point six files at the current repository link ([71c54e6](https://github.com/LamaSu/physical-capability-cloud/commit/71c54e60498998674bedce9c55af1ab852d5d1a6))
* **print-host:** the README names two documents in words, not by local path (N203) ([77b9111](https://github.com/LamaSu/physical-capability-cloud/commit/77b9111829abcef5d3d1f945e133d6890e72f06b))
* **print-host:** the README names two documents in words, not by local path (N203) ([449e5a4](https://github.com/LamaSu/physical-capability-cloud/commit/449e5a4b1b4976ce279de3f3e9b026db8af69213))
* **runbook:** add the stored-stop check, and test the drill ([10c2e5b](https://github.com/LamaSu/physical-capability-cloud/commit/10c2e5bacef36dae3eb751499605b43f6cc137cb))
* **runbook:** check that the stop was stored, and leave it set ([fd7e658](https://github.com/LamaSu/physical-capability-cloud/commit/fd7e65832abe05b4193897ebcdc677c89a145abd))
* **runbook:** check that the stop was stored, leave it set, and test the drill ([c783362](https://github.com/LamaSu/physical-capability-cloud/commit/c7833623f3c079c9f3665dde40308cc8d93418b0))
* **runbook:** cover a refused existing kernel and a kept pcc-node copy ([acf52f7](https://github.com/LamaSu/physical-capability-cloud/commit/acf52f7ebaccb5f487169db7f350a99144450a55))
* **runbook:** create the kernel and register its signing key in one call ([53aa569](https://github.com/LamaSu/physical-capability-cloud/commit/53aa56918b8351e879488401bd7fce63793a8997))
* **starter:** runbook identifies with the agent's own model ([9a5eed4](https://github.com/LamaSu/physical-capability-cloud/commit/9a5eed4db06d36520973c69b40653c5fd7165689))
* **starter:** runbook identifies with the agent's own model ([b30349e](https://github.com/LamaSu/physical-capability-cloud/commit/b30349ed6fba62b9109293870366f3bfb0dce6b5))
* **whitepaper:** keep one served source and apply five line edits ([1768e9c](https://github.com/LamaSu/physical-capability-cloud/commit/1768e9c016a1083b8228c9303e32dd3818b1fc22))
* **whitepaper:** keep one served source and apply five line edits ([d52c28a](https://github.com/LamaSu/physical-capability-cloud/commit/d52c28a174c03098cfa9a63ce2cf7427ac36fd97))


### Refactor

* **dashboard:** move WalletPageSignInAgain into components (N293-1 [MOVE]) ([02b8c33](https://github.com/LamaSu/physical-capability-cloud/commit/02b8c33dd62c0b7b0b3505af9629f6c1107af944))
* **gateway:** N296: the operator relay reads funding through jobFundingOf (with [#752](https://github.com/LamaSu/physical-capability-cloud/issues/752) N1, N2) ([2ee3550](https://github.com/LamaSu/physical-capability-cloud/commit/2ee3550774a9624b1c18f9c27026da718c4e1461))
* **gateway:** N296: the operator relay reads funding through jobFundingOf (with [#752](https://github.com/LamaSu/physical-capability-cloud/issues/752) N1, N2) ([dab8468](https://github.com/LamaSu/physical-capability-cloud/commit/dab8468f1f236001b267a7ee41de65a1a3b98e8b))

## [Unreleased]

## [0.2.0] — 2026-02-10 to 2026-03-31 (PL Genesis Hackathon Period)

> 68 commits · 17 packages + 3 apps · 623 tests passing across 37 test files

This release represents the core sovereign infrastructure sprint built during the Protocol Labs Genesis hackathon period. The primary focus was replacing centralized infrastructure dependencies with open, verifiable alternatives aligned with Filecoin, IPFS, Lit Protocol, Bittensor, and the DePIN ecosystem.

### Wave 1A — IPFS Evidence Storage (Filecoin / Storacha alignment)

**Added**

- `EvidenceStorageService` backed by Helia — content-addressed evidence bundles pinned to IPFS on every job finalization
- `ipfsCid` and `ipfsMetadataCid` fields on `EncryptedEvidenceBundle` — permanent, verifiable pointers to job outputs
- `GET /api/evidence/:bundleId/ipfs` gateway endpoint — fetch evidence directly by IPFS CID
- `IPFS archival` wired into `EvidenceEmitter.finalizeBundle()` — every completed job produces an immutable IPFS record
- `IPFSLink` and `ChainTxLink` UI components in `@pcc/ui` — clickable links from evidence bundles to IPFS gateways and block explorers

### Wave 1B — W3C Decentralized Identities + Verifiable Credentials

**Added**

- `packages/spec/src/identity/` module — `did:key` (Ed25519) and `did:pcc` DID methods from scratch
- Ed25519 key generation with base58btc multibase encoding (W3C DID spec compliant)
- `CapabilityCredential` issuance with Ed25519 signatures — machines issue verifiable credentials for capabilities they offer
- Full round-trip identity pipeline: create DID → issue VC → verify signature (31 tests passing)
- `DIDBadge` UI component in `@pcc/ui` — renders a DID with copy, format, and chain badges
- New spec types: `depin.ts`, `identity/types.ts`, `identity/did.ts`, `identity/credentials.ts`

### Wave 2A — Lit Protocol Encryption

**Added**

- `LitEncryptionService` in `@pcc/kernel` — AES-256-GCM encryption with realistic Lit Protocol access condition types
- Access conditions tied to capability ownership — only the job requester and kernel can decrypt evidence bundles
- `EncryptionService` interface with both Lit (sovereign) and fallback implementations
- 28 encryption/decryption tests passing across the kernel package
- `/evidence` and `/evidence/:bundleId` dashboard routes — encrypted bundle explorer with decrypt-on-demand

### Wave 2B — Solana Agent Wallets

**Added**

- `SolanaAgentWallet` in `@pcc/agent-runtime` — `@solana/web3.js` v1 + SPL transfers, message signing, devnet airdrop
- `SpendingTracker` with rolling window budget enforcement — agents cannot exceed per-window spend limits
- Agent spending policy factories: `userAgentPolicy`, `brokerAgentPolicy`, `kernelAgentPolicy` presets
- 3 new A2A intents: `RequestFunding`, `DelegateBudget`, `ClaimRewards`
- Multi-chain wallet types: `"base-sepolia" | "base" | "solana-devnet" | "solana"`; `"SOL"` currency
- `UnifiedKeychain` — one BIP-39 mnemonic derives all chain wallets (EVM + Solana) + DID identity

### Wave 3 — Bittensor Verification Subnet

**Added**

- `BittensorSubnetBridge` in `@pcc/verifier` — routes evidence verification requests to the Bittensor network
- `MockMiner` with quality tiers (gold/silver/bronze/unverified) and realistic scoring distributions
- `MockValidator` implementing Yuma Consensus for subnet weight aggregation
- Bittensor subnet spec document for hackathon submission (`ebd3e46`)
- `/subnet` dashboard route — live subnet health, miner leaderboard, and consensus status
- 22 Bittensor-related tests passing

### Wave 4 — DePIN Economics + Soulbound Capability NFTs

**Added**

- `CapabilityCertificateService` in `@pcc/contracts` — soulbound cNFTs (non-transferable) issued per verified capability
- `RewardEngine` — DePIN epoch tracking with weighted scoring across uptime, quality, and throughput dimensions
- `FundingHandler` in `@pcc/agent-broker` — demand detection → Alkahest escrow bridge for milestone settlement
- Capability certificates migrated from Bubblegum to **Metaplex Core** (`mpl-core`) for Solana
- Reward epochs: configurable window, participant weighting, claimable on-chain rewards
- 41 DePIN/certificate tests passing
- `/depin` dashboard route — treasury overview, certificate registry, reward epoch status, claim history

### Wave 5 — Dashboard Integration + End-to-End Sovereign Simulation

**Added**

- 9-phase sovereign e2e simulation (`scripts/sovereign-e2e-simulation.ts`): DID creation → VC issuance → IPFS pinning → Lit encryption → Bittensor verification → ZK proof → milestone escrow → DePIN reward → full teardown
- `2354d75` — "Wire real sovereign infrastructure": all sovereign services activated end-to-end in a single simulation run
- Bioluminescent Solarpunk design system: teal/cyan palette, `BorderBeam`, `AnimatedNumber`, `GlowBadge`, `tw-animate-css`
- 18 biotech capability types + 3 San Francisco lab kernels as reference Shop Kernels
- Hackathon demo: multi-hop workflow with agent auction across multiple kernels

### Sovereign Infrastructure — Cross-Cutting

**Added**

- `@pcc/onboard-kit` (new package) — SDK for teams to onboard any device onto the PCC network autonomously
  - 800+ line `AGENT_INSTRUCTIONS.md` (12 steps, 4 appendices, full type reference) readable by AI agents
  - Generic adapters: HTTP REST, sensor, camera (with mock mode for testing without hardware)
  - Scaffolder: JSON config → complete kernel project (adapters, capabilities, agent, tests) in one command
  - Validator: checks 44 capability types, pricing models, assurance tiers, adapter references (10 tests)
  - CLI: `pcc-onboard scaffold` / `pcc-onboard validate` commands
  - `/onboard/kit` dashboard page with integration steps, protocol templates, capability browser

- `@pcc/mcp-server` (new package) — PCC as an MCP server; plug directly into Claude Code or Cursor
  - 14 tools: `pcc_list_capabilities`, `pcc_search_capabilities`, `pcc_build_contract`, `pcc_calculate_price`, `pcc_list_evidence`, `pcc_subnet_status`, `pcc_depin_stats`, and 7 more
  - Agents can discover, price, and book physical capabilities without leaving their IDE

- `@pcc/orchestrator` (new package) — intra-kernel instrument choreography
  - `TransferGraph`, `ResourcePool`, `SampleTracker`, `ProtocolEngine`, `AutomationTracker`, `ProtocolRunner`
  - `/orchestrator` and `/orchestrator/:kernelId` dashboard routes

- `@pcc/contracts` — Solidity: `MilestoneEscrow`, `MockUSDC`; Foundry test suite; TypeScript ABI exports
- `@pcc/payments` — x402 payment protocol middleware + client wired end-to-end through gateway
- Noir ZK circuits: `evidence_inclusion` (Pedersen Merkle proof) and `tier_compliance`
- `NoirProofService` — real ZK proof generation with transparent mock fallback
- `CommitmentService` in `@pcc/verifier` — Merkle commitment trees for evidence bundle inclusion proofs
- `ZKProofService` in `@pcc/verifier` — ZK proof generation and verification pipeline

- **Protocol system** — shareable, forkable multi-instrument workflows with progressive robot automation
  - `/protocols`, `/protocols/new`, `/protocols/:templateId`, `/protocols/:templateId/edit` routes
  - `/protocol-runs`, `/protocol-runs/:runId` — live DAG execution view with status-colored nodes

- **Persistence layer** — `@pcc/db` (SQLite + Drizzle ORM): 17 tables, 8 repositories, seed data
- **SIWE authentication** — Sign-In with Ethereum nonce/verify/session flow in gateway + dashboard
- **ERC-8004 registries** — identity, reputation, and validation registries as Solidity contracts

- **Full agent skills manifest** — 65+ REST endpoints + 13 A2A intents documented for agent consumption
- **BYOA model** — agents connect to PCC directly with no proxy; agent-package.json published alongside gateway
- **Agent-first chat dashboard** with Meteora DLMM capability pricing integration

### Infrastructure / DevOps

**Added**

- Railway deployment: Dockerfile (single-stage to preserve pnpm symlinks), `railway.toml`, startup error handling, healthcheck
- GitHub Actions CI/CD: build, test, Foundry tests, dashboard bundle size reporting
- `isMain` guard in kernel `server.ts` — prevents auto-start on import (fixes test isolation on Linux + Windows)
- Docker: cache-bust headers, `@fastify/static` version pin for Fastify 4 compatibility
- SSE mock data producers for live sensor, batch, and log streaming in development

**Fixed**

- DB schema mismatch and seed idempotency on Railway redeploy
- `isMain` detection on Linux — switched to `fileURLToPath` comparison
- SPA fallback: gateway reads `index.html` directly instead of `sendFile` (fixes 404 on deep routes)
- Static file serving for `agent-package.json`, `docs/`, `tools.json`

---

## [0.1.0] — 2026-02-10 to 2026-03-09 (Foundation)

> 14 commits · Initial MVP through first complete multi-package build

### Added

- `@pcc/spec` — canonical types, Zod schemas, ID generation, hashing
- `@pcc/kernel` — Shop Kernel runtime: device adapters (OctoPrint, Modbus TCP, OPC-UA), `EvidenceEmitter`, `JobRunner`, `SensorPipeline`, `BatchTracker`
- `@pcc/scheduler` — `WorkflowCompiler` (DAG topological sort), `CapabilityRouter`
- `@pcc/verifier` — `VerifierMarket`, `EvidenceVerifier`, `ZKProofService`
- `@pcc/agent-runtime` — `BaseAgent`, `AgentWallet` (viem/EVM), `SpendingPolicy`
- `@pcc/agent-user` — `UserAgent`: discover, negotiate, submit, build contracts
- `@pcc/agent-broker` — `BrokerAgent`: routing, escrow management, NLP intent parsing
- `@pcc/agent-kernel` — `KernelAgent`: wraps kernel runtime, manages jobs and evidence
- `@pcc/a2a` — 27+ typed intents, `MessageBus`, `Conversations`
- `@pcc/contract-builder` — schema-driven contract builder: templates, profiles, resolver, pricing, validator
- `@pcc/gateway` — Fastify REST/SSE: 20+ route files, `StreamHub`, SIWE auth, x402 payment gate
- `@pcc/ui` — Solarpunk component library: 64+ files, design tokens, all dashboard primitives
- `apps/dashboard` — Vite SPA: 44+ routes, React Flow DAG editors, 18-step onboarding tour
- Agent-to-agent interaction layer with `MessageBus` pub/sub
- Dashboard: Contract Builder, Workflow Builder, Sensor Dashboard, Batch Tracking, Evidence Explorer, Logistics Hub, Operator Dashboard, Space Finder, Equipment Marketplace, Escrow Dashboard
- Onboarding: 7-step Machine Onboarding Wizard with AI sidebar, Setup Wizard, Tutorial
- `@pcc/payments` x402 protocol wired end-to-end

---

## Architecture Overview

```
Shop Kernels = Availability Zones (physical sites with equipment)
Capabilities = Billable units (what machines CAN DO, not the machines themselves)
Assurance Tiers = SLAs (0-3, escalating evidence / bonds / challenge windows)
Settlement = Milestone escrow on-chain (MilestoneEscrow.sol)
Microservice payments = x402 protocol
Evidence = IPFS-pinned, Lit-encrypted, Bittensor-verified, ZK-proven
Identity = W3C DIDs (did:key + did:pcc), Verifiable Credentials
DePIN = Soulbound cNFTs per capability + epoch reward engine
```

**Stack:** pnpm monorepo · TypeScript (ES2022/NodeNext/strict) · Turbo · Vitest · Viem · Zod · Fastify · Solidity (Foundry) · React 19 · React Router v7 · TanStack Query v5 · Zustand v5 · Tailwind v4 · React Flow · Recharts

---

[Unreleased]: https://github.com/LamaSu/physical-capability-cloud/commits/master
[0.2.0]: https://github.com/LamaSu/physical-capability-cloud
[0.1.0]: https://github.com/LamaSu/physical-capability-cloud
