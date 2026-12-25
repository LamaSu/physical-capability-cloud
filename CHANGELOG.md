# Changelog

All notable changes to **Physical Capability Cloud (PCC)** are documented here.

PCC is an open cloud control plane for physical manufacturing capabilities — "AWS for the physical world." Shop Kernels are Availability Zones. Capabilities are the billable unit (not machines — what machines *can do*). Settlement flows through milestone escrow on-chain. Verification is sovereign: IPFS-pinned evidence, Lit Protocol encrypted bundles, Bittensor-validated quality, W3C DIDs, and ZK Merkle proofs.

This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

---

## 1.0.0 (2026-12-25)


### Features

* **adk:** bring the machine, sensor and camera adapter examples into the ADK ([043839f](https://github.com/LamaSu/physical-capability-cloud/commit/043839fcab69ea19ae01eed2794d1a859fc94828))
* **adk:** bring the machine, sensor and camera adapter examples into the ADK ([5311c00](https://github.com/LamaSu/physical-capability-cloud/commit/5311c0034d4d01564d82074b7610776273e631f2))
* **adk:** carry the onboarding runbook and the agent's rules as a pinned, hashed context module ([9251012](https://github.com/LamaSu/physical-capability-cloud/commit/9251012fb8eeac35d3f8c818fb40529784e2cb93))
* **adk:** carry the onboarding runbook and the agent's rules as a pinned, hashed context module ([21a01c8](https://github.com/LamaSu/physical-capability-cloud/commit/21a01c80e5c7ccc397e5915ef521cd377c604704))
* **adk:** check a kernel and capability listing locally, before the agent sends it ([40cc706](https://github.com/LamaSu/physical-capability-cloud/commit/40cc7064241becbde4317fde349953988922114b))
* **adk:** check a kernel and capability listing locally, before the agent sends it ([17cea7a](https://github.com/LamaSu/physical-capability-cloud/commit/17cea7a532571697088241ff327e7a14d303c0d8))
* **adk:** give the ADK each tool's description and input schema, and the package's own instructions ([8b0ebf6](https://github.com/LamaSu/physical-capability-cloud/commit/8b0ebf67105d4821e49e0f98fe96cd223be8f97c))
* **adk:** give the ADK each tool's description and input schema, and the package's own instructions ([30b6749](https://github.com/LamaSu/physical-capability-cloud/commit/30b67492b1116d594e3b3b7e0a6c574e39abbeb2))
* **adk:** walk a kit version's parents offline and report license, dependency and evidence gaps ([e229822](https://github.com/LamaSu/physical-capability-cloud/commit/e2298220ed2846180956d29be13cc21b2e111c92))
* **adk:** walk a kit version's parents offline and report license, dependency and evidence gaps ([ff05c78](https://github.com/LamaSu/physical-capability-cloud/commit/ff05c78edd75ca67ee35e8afa6d369e74634f8c5))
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
* **dashboard:** install page lets the user choose and confirm the adapter ([7fa6f0e](https://github.com/LamaSu/physical-capability-cloud/commit/7fa6f0e70c38b40a18b135eb4b5d9bfe3475ab5a))
* **dashboard:** install page lets the user choose and confirm the adapter ([d47d50b](https://github.com/LamaSu/physical-capability-cloud/commit/d47d50b5fdfdf523ea34b7dea1ca0c8ee62dd7e5))
* **dashboard:** open the sign-in page with two doors ([b783e6f](https://github.com/LamaSu/physical-capability-cloud/commit/b783e6f777f333bc738b7223ca430d9984465709))
* **dashboard:** put the tool animation on the sign-in page ([b6fecae](https://github.com/LamaSu/physical-capability-cloud/commit/b6fecaeaf42e292c1ee3b8faef2f21896df49da2))
* **dashboard:** read-only /fund/:jobId funding page (N293-1) ([8cd5913](https://github.com/LamaSu/physical-capability-cloud/commit/8cd591341cb8c412dc3b2c8ec4922d6e0a6359b0))
* **dashboard:** read-only panel of open offers matched to the operator's kernels ([9c4643b](https://github.com/LamaSu/physical-capability-cloud/commit/9c4643b9e9147fb2a4952be37542e6fcf66cbd58))
* **dashboard:** read-only panel of open offers matched to the operator's kernels ([eed1975](https://github.com/LamaSu/physical-capability-cloud/commit/eed19754526c9cde1c393f4c05ac46f4c22e1ae9))
* **dashboard:** site-served fonts and a two-door sign-in page ([c43e591](https://github.com/LamaSu/physical-capability-cloud/commit/c43e591f5c9101befebc9c909e04bd4551ea382c))
* **economics:** bind checks IP licenses against the server's anchors (CP-1) ([0293dd8](https://github.com/LamaSu/physical-capability-cloud/commit/0293dd8f93ae94920b058f96253927c19c8b4405))
* **economics:** bind checks IP licenses against the server's anchors (CP-1) ([941ddc7](https://github.com/LamaSu/physical-capability-cloud/commit/941ddc7cdfcabbe48897d0770b5c127d1725b5ba))
* **gateway:** a kit's publisher can retire a version; it stops new bindings and stays readable ([47b8b73](https://github.com/LamaSu/physical-capability-cloud/commit/47b8b7355c69b545080fa34fd3639c0f27326148))
* **gateway:** a kit's publisher can retire a version; it stops new bindings and stays readable ([b8645ab](https://github.com/LamaSu/physical-capability-cloud/commit/b8645abea60bb68b9e6d6bd1060347f97f558d1d))
* **gateway:** ask for notify and contact consent explicitly on the summit signup page ([062ad01](https://github.com/LamaSu/physical-capability-cloud/commit/062ad01c2419735d12d3de384d73216f303b7419))
* **gateway:** ask for notify and contact consent explicitly on the summit signup page ([ea433f2](https://github.com/LamaSu/physical-capability-cloud/commit/ea433f27769e5cb6b9d6679dcf2c5943ec1bf449))
* **gateway:** check an agent's machine identification without a model call or registration ([2847ac7](https://github.com/LamaSu/physical-capability-cloud/commit/2847ac74a56b67ab97d61b6762230bf6d6913735))
* **gateway:** check an agent's machine identification without a model call or registration ([b926c84](https://github.com/LamaSu/physical-capability-cloud/commit/b926c844dd7918329a34b0c7bc4c714138ef3e24))
* **gateway:** collect performance record candidates from stored evidence with re-verified signatures ([924a59d](https://github.com/LamaSu/physical-capability-cloud/commit/924a59d24c00c2c093903bfdfe3e1db38e525b95))
* **gateway:** collect performance record candidates from stored evidence with re-verified signatures ([5c41ff3](https://github.com/LamaSu/physical-capability-cloud/commit/5c41ff35def7f9fee084b99d5a76bbf2eea0fa89))
* **gateway:** compose stored candidates, dispute status and grants into one performance record export ([cd6246c](https://github.com/LamaSu/physical-capability-cloud/commit/cd6246cc2b45b77233e51def7f3c253051612dbb))
* **gateway:** compose stored candidates, dispute status and grants into one performance record export ([3b5053f](https://github.com/LamaSu/physical-capability-cloud/commit/3b5053f6f375e349fcae654f228d26245ef6d419))
* **gateway:** feature switches, the server side (N400-A, run 1) ([df39f31](https://github.com/LamaSu/physical-capability-cloud/commit/df39f3166c6166f0063566b93b302025cfa667d6))
* **gateway:** feature switches, the server side (N400-A) ([c77eb25](https://github.com/LamaSu/physical-capability-cloud/commit/c77eb25d53d2699e5f569738f995936035a25b2d))
* **gateway:** one resource schedule with expiring holds shared by every listing on a resource ([25c52f8](https://github.com/LamaSu/physical-capability-cloud/commit/25c52f8cf615beee1621a48ca925fb6cd2df5d8c))
* **gateway:** one resource schedule with expiring holds shared by every listing on a resource ([93c8c27](https://github.com/LamaSu/physical-capability-cloud/commit/93c8c27440860032ade535fe23f31b85e5d8d740))
* **gateway:** project completed work into a grant-checked portable performance record export ([4b6db47](https://github.com/LamaSu/physical-capability-cloud/commit/4b6db47f0877e5dea4abadc2a18446e84ef1b94c))
* **gateway:** project completed work into a grant-checked portable performance record export ([8c41e87](https://github.com/LamaSu/physical-capability-cloud/commit/8c41e87ef16994d71ff2bf8db784f3d471c9b203))
* **gateway:** read stored dispute words for performance record candidates, failing closed ([be22784](https://github.com/LamaSu/physical-capability-cloud/commit/be227848741c721e53b69c4546283944b2f46dbc))
* **gateway:** read stored dispute words for performance record candidates, failing closed ([2ec1386](https://github.com/LamaSu/physical-capability-cloud/commit/2ec138670587d9a7631e4f760670ae2e2560def3))
* **gateway:** read-only per-unit balance report that refuses unreachable escrow states ([d494cab](https://github.com/LamaSu/physical-capability-cloud/commit/d494cab21e120623f73970e080ac3a03af2cbcc6))
* **gateway:** read-only per-unit balance report that refuses unreachable escrow states ([e0db154](https://github.com/LamaSu/physical-capability-cloud/commit/e0db15414645b9473ba53490e386d41c72468fda))
* **gateway:** record explicit notify and contact consent on waitlist signups ([5af72aa](https://github.com/LamaSu/physical-capability-cloud/commit/5af72aa0d8f283a624344f539329ae76370de393))
* **gateway:** record explicit notify and contact consent on waitlist signups ([2e20ca7](https://github.com/LamaSu/physical-capability-cloud/commit/2e20ca704595871f81e95ab93bb1ac1ece761a1c))
* **gateway:** resolve performance record dispute status from stored dispute words, failing closed ([b651d99](https://github.com/LamaSu/physical-capability-cloud/commit/b651d99f2f659d41b9a7d7fd97e39eb8300dab98))
* **gateway:** resolve performance record dispute status from stored dispute words, failing closed ([90123a6](https://github.com/LamaSu/physical-capability-cloud/commit/90123a616a9c37121928df9499b0b20424ee5e5c))
* **gateway:** select listings for an exact buyer request with bounded input and unranked order ([86d06b5](https://github.com/LamaSu/physical-capability-cloud/commit/86d06b5dd0c96327ca47e74a114c199614ef9b74))
* **gateway:** select listings for an exact buyer request with bounded input and unranked order ([f9403e0](https://github.com/LamaSu/physical-capability-cloud/commit/f9403e04dbe3fea9fc7d819e48f6962b7083dd79))
* **gateway:** tool catalog entries survive a restart, with caps and owners ([c60df8f](https://github.com/LamaSu/physical-capability-cloud/commit/c60df8f67091fea3645da762fb8b35786ccaeb13))
* **gateway:** tool catalog entries survive a restart, with caps and owners ([2a0153b](https://github.com/LamaSu/physical-capability-cloud/commit/2a0153b9aa3d7cb147be48660d0381bb1e02f789))
* **kernel:** send JobRunner's machine commands through a run gate ([b70afd2](https://github.com/LamaSu/physical-capability-cloud/commit/b70afd23e77eef61440380d04513bdc8c3548e21))
* **kernel:** send JobRunner's machine commands through a run gate ([667bc08](https://github.com/LamaSu/physical-capability-cloud/commit/667bc084c012a26f2e368703bb14a0a409ab6163))
* **pcc-node:** gate each run on a fresh stop reading, a device breaker and a single-use grant ([47a4e51](https://github.com/LamaSu/physical-capability-cloud/commit/47a4e5144890b3adca5215af02737e459d3c42b1))
* **pcc-node:** gate each run on a fresh stop reading, a device breaker and a single-use grant ([192c1d1](https://github.com/LamaSu/physical-capability-cloud/commit/192c1d1a458a8a39c5d963b19bce3a74f40b1510))
* **pcc-node:** keep each job's signed evidence on disk and redeliver the exact package after restart ([fd7e455](https://github.com/LamaSu/physical-capability-cloud/commit/fd7e4552d7bdcf0b711e0795345f65a66aea2599))
* **pcc-node:** keep each job's signed evidence on disk and redeliver the exact package after restart ([6b624d9](https://github.com/LamaSu/physical-capability-cloud/commit/6b624d9a7350cf55b73fb0a48ffaaae2c1d4c959))
* **pcc-node:** merge the runtime spawn guard into master ([e980ac7](https://github.com/LamaSu/physical-capability-cloud/commit/e980ac76dbecba840d5c2c7dc84833bf8ac0b688))
* **pcc-node:** run the pcc-node command through a guarded entry (N121) ([35c2efc](https://github.com/LamaSu/physical-capability-cloud/commit/35c2efcac31d9849c86efeb571af00e1191e9185))
* **pcc-node:** show the gateway's paused reply (N400-C4, run 1) ([a0de0ba](https://github.com/LamaSu/physical-capability-cloud/commit/a0de0bae9880644f983e12ae21da43a4befd88d8))
* **pcc-node:** show the gateway's paused reply (N400-C4) ([4212785](https://github.com/LamaSu/physical-capability-cloud/commit/4212785f20ce8cebb564d257bc8a2ae34e848eff))
* **readmodels:** count only mainnet escrow rows in money totals ([3d093c9](https://github.com/LamaSu/physical-capability-cloud/commit/3d093c97c26a70798ae5dc4d4849759cb5097a69))
* **readmodels:** count only mainnet escrow rows in money totals ([61928af](https://github.com/LamaSu/physical-capability-cloud/commit/61928afca3136f6a0a31f970fe5fcca8dc06b6d0))
* **reputation:** read-only reputation profile for a kernel or agent ([59c7411](https://github.com/LamaSu/physical-capability-cloud/commit/59c74119d2ca2ec5d45274e1b6526cf35b6383d8))
* **reputation:** read-only reputation profile for a kernel or agent ([3d89cb4](https://github.com/LamaSu/physical-capability-cloud/commit/3d89cb4826c20487fcaf52e3bd1b864442503f04))
* **spec,contracts:** compile operator bond terms and check them before funding ([b2b4ad4](https://github.com/LamaSu/physical-capability-cloud/commit/b2b4ad4116865b46a19e5342e06b8282531ab803))
* **spec,contracts:** compile operator bond terms and check them before funding ([e691666](https://github.com/LamaSu/physical-capability-cloud/commit/e691666b6dfe3c630aac2dfd983c4b5cee025670))
* **spec,gateway:** one payout address per operator, and bindDeal checks the policy subject (CP-1, N447) ([66501fc](https://github.com/LamaSu/physical-capability-cloud/commit/66501fc0e138230ebed75685851aca9ba6cfedb1))
* **spec,gateway:** one payout address per operator, and bindDeal checks the policy subject (CP-1, N447) ([869f0a5](https://github.com/LamaSu/physical-capability-cloud/commit/869f0a5f91f6ee50d98c6137c3f3275925cfc74a))
* **spec:** add buyer intervention types and the declaration check ([6bb7557](https://github.com/LamaSu/physical-capability-cloud/commit/6bb7557bec669387ada8321cc0080997e90626a1))
* **spec:** add exact predicate eligibility evaluator with stable reason codes ([d5572f7](https://github.com/LamaSu/physical-capability-cloud/commit/d5572f7059fb6bdefca9fd4a533892a7e56d2cb6))
* **spec:** add exact predicate eligibility evaluator with stable reason codes ([7a32f34](https://github.com/LamaSu/physical-capability-cloud/commit/7a32f3409347a548439efed2f110e5b4adf73f57))
* **spec:** add illustrative economics fixtures re-derived by the compiler ([1bfab58](https://github.com/LamaSu/physical-capability-cloud/commit/1bfab582b8848b56a6bf458237c07bd41bcae348))
* **spec:** add illustrative economics fixtures re-derived by the compiler ([779c4e4](https://github.com/LamaSu/physical-capability-cloud/commit/779c4e4005228aeacdce1ec371a38ce45e1ae37a))
* **spec:** add the ChallengeDescriptor v0 type and schema ([88ba155](https://github.com/LamaSu/physical-capability-cloud/commit/88ba155714ab76ecd0280747fdd4b9a1c6f9408a))
* **spec:** add the ChallengeDescriptor v0 type and schema ([845f3de](https://github.com/LamaSu/physical-capability-cloud/commit/845f3de2080d7bed96e1cde529995dc796b7fbc4))
* **spec:** ask privately for one missing predicate fact and rerun the unchanged request with a versioned answer ([f44e118](https://github.com/LamaSu/physical-capability-cloud/commit/f44e11858e2dfc172385a399bd47b45819d26dc5))
* **spec:** ask privately for one missing predicate fact and rerun the unchanged request with a versioned answer ([d21f32a](https://github.com/LamaSu/physical-capability-cloud/commit/d21f32a557f7bbc530f8b1acb299f8b8c3760bc8))
* **spec:** bind evidence map entries to their producer and a separate independent verifier ([8c99d26](https://github.com/LamaSu/physical-capability-cloud/commit/8c99d2604bdb48606d6f6a56e4ab60a354cb51bf))
* **spec:** bind evidence map entries to their producer and a separate independent verifier ([9c80e7e](https://github.com/LamaSu/physical-capability-cloud/commit/9c80e7ea03117c83a99386b8d4c43658a07645fc))
* **spec:** check each physical handoff edge before its destination step may start ([44ac6a0](https://github.com/LamaSu/physical-capability-cloud/commit/44ac6a019e31074705a8578398ae419c174f6d5c))
* **spec:** check each physical handoff edge before its destination step may start ([e289133](https://github.com/LamaSu/physical-capability-cloud/commit/e289133a68b315f0bbb607dd8902de49bc748165))
* **spec:** contract intake questions for people offering machines ([d694bcb](https://github.com/LamaSu/physical-capability-cloud/commit/d694bcb3aa469bbf9184509dfca8c7e8acc29f5c))
* **spec:** contract intake questions for people offering machines ([2adcf84](https://github.com/LamaSu/physical-capability-cloud/commit/2adcf8401e4aeed1575799421f66fed01a87ce98))
* **spec:** CSD resolve refuses a profile that widens its base (N542) ([83c43d8](https://github.com/LamaSu/physical-capability-cloud/commit/83c43d82fbf4c5cf96cca7ea5063ce8c755a829c))
* **spec:** keep requests, redacted notices, invitations and replies apart, bound to one revision ([f4f4f14](https://github.com/LamaSu/physical-capability-cloud/commit/f4f4f14a94f10a5bf9a0d58843d44a6cd3fd422a))
* **spec:** keep requests, redacted notices, invitations and replies apart, bound to one revision ([3407417](https://github.com/LamaSu/physical-capability-cloud/commit/3407417e245129ec7306ee58d603713187860d3f))
* **spec:** map plan steps to pinned evidence requirements and check packages fail-closed ([255c802](https://github.com/LamaSu/physical-capability-cloud/commit/255c8023e8b98106bd6786d069506719b7cd5db9))
* **spec:** map plan steps to pinned evidence requirements and check packages fail-closed ([f975ca9](https://github.com/LamaSu/physical-capability-cloud/commit/f975ca9c960cdcccde3ed1cd240207186c4e9adb))
* **spec:** name and email optional in setup questions ([b658315](https://github.com/LamaSu/physical-capability-cloud/commit/b658315d629ab11201d53a862e186e8e2c5ae34a))
* **spec:** name and email optional in setup questions ([12e63f5](https://github.com/LamaSu/physical-capability-cloud/commit/12e63f5a36aac9cafd8d0c20cee49ff4f4cfd5f1))
* **spec:** name the compared fact keys on every eligibility result and selection gap ([7542094](https://github.com/LamaSu/physical-capability-cloud/commit/75420941346b96be1b79cd2a9bf6387c8390dc89))
* **spec:** name the compared fact keys on every eligibility result and selection gap ([e0b06f2](https://github.com/LamaSu/physical-capability-cloud/commit/e0b06f2ecb58004d1bfda4793e72576060e0f97f))
* **spec:** record evidence format 1 in each evidence map entry and refuse packages in any other ([4e557a2](https://github.com/LamaSu/physical-capability-cloud/commit/4e557a239658285e24734a45a9128c5018d3e8f6))
* **spec:** record evidence format 1 in each evidence map entry and refuse packages in any other ([a169dde](https://github.com/LamaSu/physical-capability-cloud/commit/a169dded17dacb30b27273a4e00e095c2165bede))
* **spec:** refuse evidence packages off the step's measurement profile or past its deadline ([71f82e9](https://github.com/LamaSu/physical-capability-cloud/commit/71f82e9d6004fd96b0b75351a9c2da6b34f543d7))
* **spec:** refuse evidence packages off the step's measurement profile or past its deadline ([aa0ede4](https://github.com/LamaSu/physical-capability-cloud/commit/aa0ede4df09656f0b2a25e5193e9bf3b9876a555))
* **spec:** request a repeat measurement for a bound-straddling fact only when explicitly permitted ([62a64c0](https://github.com/LamaSu/physical-capability-cloud/commit/62a64c0c7eb478c22629045c4935be09914ae58d))
* **spec:** request a repeat measurement for a bound-straddling fact only when explicitly permitted ([b4a9720](https://github.com/LamaSu/physical-capability-cloud/commit/b4a97203b112f4645912d62ee693ae0090e78c75))
* **spec:** resolve nested contribution rights graph with evidenced invocations ([ba3fb6c](https://github.com/LamaSu/physical-capability-cloud/commit/ba3fb6c7faa976ba5560141816363be3856f8e57))
* **spec:** resolve nested contribution rights graph with evidenced invocations ([2f0c961](https://github.com/LamaSu/physical-capability-cloud/commit/2f0c961fc933901ffa98ccc5f23e5f75130e90f2))
* **spec:** resolve one pinned capability definition and its evidence requirements, fail closed ([d7e004e](https://github.com/LamaSu/physical-capability-cloud/commit/d7e004e5b9034bb77fa9c26f9d9791e19e73835c))
* **spec:** resolve one pinned capability definition and its evidence requirements, fail closed ([cd95d39](https://github.com/LamaSu/physical-capability-cloud/commit/cd95d3976a33d087182859fa15a93fc83d43fcfb))
* **spec:** select offers that satisfy every request predicate, in stable order with permitted gaps ([a9bdc1e](https://github.com/LamaSu/physical-capability-cloud/commit/a9bdc1e0e85d52115fceebff60b38b6434f6bb00))
* **spec:** select offers that satisfy every request predicate, in stable order with permitted gaps ([929008f](https://github.com/LamaSu/physical-capability-cloud/commit/929008fb9caee16d24e822f7a4f7a76c093b982a))
* **spec:** verify stored accepted-deal preimages and refuse unrecognized versions ([5630369](https://github.com/LamaSu/physical-capability-cloud/commit/56303697e32d71bd94390e4e897d0feff7a9f4ff))
* **spec:** verify stored accepted-deal preimages and refuse unrecognized versions ([075a345](https://github.com/LamaSu/physical-capability-cloud/commit/075a3458bc294fbf8b0bf7fc650d197677105a7e))
* **spec:** vocabulary v3, receipt.kernel_signed drops its ident.registered_key dependency, so the production gate admits document-print-leg tier 1 (S3) ([16b05ad](https://github.com/LamaSu/physical-capability-cloud/commit/16b05ad27d49e7401fd9a0d6d9953ac98c2a974f))
* **spec:** vocabulary v3, receipt.kernel_signed drops its ident.registered_key dependency, so the production gate admits document-print-leg tier 1 (S3) ([501dfc9](https://github.com/LamaSu/physical-capability-cloud/commit/501dfc9e919f987855961f8758cf9c718babcaf9))


### Bug Fixes

* **adk:** HTTP example counts only a mapped busy status as a live observation ([f0d281d](https://github.com/LamaSu/physical-capability-cloud/commit/f0d281d4e63c14aba9d7b7ee5a5e99146d2454a4))
* **adk:** HTTP example counts only a mapped busy status as a live observation ([98b756e](https://github.com/LamaSu/physical-capability-cloud/commit/98b756e647521aa3f4a5fd54e1c73fe53030e776))
* **adk:** HTTP example counts only a mapped non-idle status as a live observation ([5bbfa5d](https://github.com/LamaSu/physical-capability-cloud/commit/5bbfa5d7394117207963bbdffed1bc2797c0b605))
* **adk:** HTTP example counts only a mapped non-idle status as a live observation ([048783f](https://github.com/LamaSu/physical-capability-cloud/commit/048783fc2afc3b7327667875c7e11a0d0cb1068e))
* **adk:** HTTP example ends unseen jobs from the device record or a not-observed deadline ([3a8e48c](https://github.com/LamaSu/physical-capability-cloud/commit/3a8e48ca183abf862c14693d6d0ae51e811d391d))
* **adk:** HTTP example ends unseen jobs from the device record or a not-observed deadline ([6799316](https://github.com/LamaSu/physical-capability-cloud/commit/6799316561dba0f6f98f065defc34ed950274612))
* **adk:** HTTP example ignores idle full progress until the current job is seen live ([6d81428](https://github.com/LamaSu/physical-capability-cloud/commit/6d814283b5d5c1280b24cfc36683295f2c61231a))
* **adk:** HTTP example ignores idle full progress until the current job is seen live ([77bc0c9](https://github.com/LamaSu/physical-capability-cloud/commit/77bc0c92e624ac5169bb4e183beb0dc9ac1b5f98))
* **adk:** HTTP, sensor and camera examples follow the kernel's adapter contract ([d341064](https://github.com/LamaSu/physical-capability-cloud/commit/d341064c6dfbf0b7cb24e4aeaee1e5cbaaa39794))
* **adk:** HTTP, sensor and camera examples follow the kernel's adapter contract ([6f415fe](https://github.com/LamaSu/physical-capability-cloud/commit/6f415fe71e651619ce3b2b022d3e6677a379ce76))
* **adk:** the HTTP example reads device status on every poll ([3c29005](https://github.com/LamaSu/physical-capability-cloud/commit/3c2900551e5684c288fabe9c0c5a0efe86dafc2e))
* **adk:** the HTTP example reads device status on every poll ([34a677d](https://github.com/LamaSu/physical-capability-cloud/commit/34a677d338da9e968abd1a8dd93a93fe7c2fc0e5))
* **agent-support,dashboard:** identify step names only accepted adapters ([87a99ee](https://github.com/LamaSu/physical-capability-cloud/commit/87a99ee07b739de1cc09a85b2517970458da0233))
* **agent-support,dashboard:** identify step names only accepted adapters ([4962d85](https://github.com/LamaSu/physical-capability-cloud/commit/4962d85cd648aa2f603a774b969783278b85df5d))
* **agent-support:** clean the photo tool's names and give a 413 its own reason ([2306a67](https://github.com/LamaSu/physical-capability-cloud/commit/2306a67b23fa8f397356e8fc2b31ca501d9a4b84))
* **agent-support:** clean the photo tool's names and give a 413 its own reason ([d932927](https://github.com/LamaSu/physical-capability-cloud/commit/d932927e3330ba96ab5c1fadd1b555556af3194f))
* **agent-support:** identify a machine photo through the gateway's served route ([6d077f4](https://github.com/LamaSu/physical-capability-cloud/commit/6d077f407782e580ae31c74ae597d7bfc6fac9b0))
* **agent-support:** identify a machine photo through the gateway's served route ([54e7795](https://github.com/LamaSu/physical-capability-cloud/commit/54e7795363002280165b9882aa34843560afc8e2))
* **commentary:** show the gateway's pause to a paused viewer (N400-C1 fix 1) ([48804db](https://github.com/LamaSu/physical-capability-cloud/commit/48804db1444daddad6f6e20f7523a14ef9408b58))
* **contracts:** refuse the bond vault's own address as a transfer recipient ([0696e44](https://github.com/LamaSu/physical-capability-cloud/commit/0696e4433bcac67d50c9fd33ad3256bdecca8575))
* **dashboard,ui:** Dashboard nav item opens /dashboard; label the sidebar nav ([f9a7e10](https://github.com/LamaSu/physical-capability-cloud/commit/f9a7e10c730c16beda6c73d34c358a00de053493))
* **dashboard,ui:** Dashboard nav item opens /dashboard; label the sidebar nav ([368e6af](https://github.com/LamaSu/physical-capability-cloud/commit/368e6aff79036d24929fa3350d22fcb1bfb1ef04))
* **dashboard:** /fund absorbs every renewal in a key change's first pass (N293-1 fix4) ([189ab75](https://github.com/LamaSu/physical-capability-cloud/commit/189ab75221d56b04f1f63c9ccfb93a546cf73bfa))
* **dashboard:** /fund ends a key change's prepare-read 401 at the remedy (N293-1 fix3) ([82b1b79](https://github.com/LamaSu/physical-capability-cloud/commit/82b1b790608761e4c1db6a84fbadae717e1f6815))
* **dashboard:** draw the sign-in arrows and name the copy buttons ([c2ce2d0](https://github.com/LamaSu/physical-capability-cloud/commit/c2ce2d0f23eb70929985434c732e57e3992d4fc3))
* **dashboard:** drop heartbeat availability and counts from /discover ([28c475f](https://github.com/LamaSu/physical-capability-cloud/commit/28c475f7560838b43cfb7dcdb7cb5934a5a13510))
* **dashboard:** install page identifies machines from the operator's own agent or by hand, sending nothing ([d1444b5](https://github.com/LamaSu/physical-capability-cloud/commit/d1444b51eedd518acbf40f12b2528e05e40f7528))
* **dashboard:** install page identifies machines from the operator's own agent or by hand, sending nothing ([df07e7f](https://github.com/LamaSu/physical-capability-cloud/commit/df07e7fc339629c250d87d2a9d7e96af96036b34))
* **dashboard:** match the tour to /discover and pin the page in tests ([a86c07b](https://github.com/LamaSu/physical-capability-cloud/commit/a86c07becfd4bf87848bc45887430e0b9057f3ef))
* **dashboard:** onboarding chat shows a verified run only when the gateway confirms it ([6ef04c6](https://github.com/LamaSu/physical-capability-cloud/commit/6ef04c648a0d55b082fc6fa9544acb247c3190f9))
* **dashboard:** onboarding chat shows a verified run only when the gateway confirms it ([9e16b6b](https://github.com/LamaSu/physical-capability-cloud/commit/9e16b6b490cbc425a63dc1d9940bbdf4eae357f1))
* **dashboard:** serve the app's fonts from the site itself ([49ab24c](https://github.com/LamaSu/physical-capability-cloud/commit/49ab24c3316f864925d6e3afb6d2d2d7317c606a))
* **dashboard:** setup page identifies machines by hand only, sending no photo ([a32d516](https://github.com/LamaSu/physical-capability-cloud/commit/a32d516832598ae51a1f9ed826660a0f332500a8))
* **dashboard:** setup page identifies machines by hand only, sending no photo ([b023706](https://github.com/LamaSu/physical-capability-cloud/commit/b02370639e9a164e26484521839a08398bc6e5eb))
* **dashboard:** setup pages stop claiming a registration and offering a network scan; landing links reach the public chat (N240) ([ea19b27](https://github.com/LamaSu/physical-capability-cloud/commit/ea19b278b37bdc9a1f193b3ab3bb6b7c9335bf1b))
* **dashboard:** setup pages stop claiming a registration and offering a network scan; landing links reach the public chat (N240) ([8f8f2d8](https://github.com/LamaSu/physical-capability-cloud/commit/8f8f2d84d401ec5550c2e1ae0405531c7cde7289))
* **dashboard:** show Command Center job chips and completed count by phase ([ee5fe5e](https://github.com/LamaSu/physical-capability-cloud/commit/ee5fe5e03eb7ad372775581f032c376ca1c07a7c))
* **dashboard:** show the shared execution phase on the Jobs list chips ([3640cf6](https://github.com/LamaSu/physical-capability-cloud/commit/3640cf6e4e32a6e1a4baf9ad5e94ef274a8dd855))
* **dashboard:** show the shared execution phase on the Jobs list chips ([536b8c5](https://github.com/LamaSu/physical-capability-cloud/commit/536b8c554ea796e840a0f9a118bdf5e5b26e7526))
* **dashboard:** the Funded Key tab says who holds the key (N217) ([1624dae](https://github.com/LamaSu/physical-capability-cloud/commit/1624dae12c194867178bea0091e4f4cd9ba7172e))
* **dashboard:** the install page decodes photos on more browsers and keeps only the newest pick (N392) ([c1b1b9f](https://github.com/LamaSu/physical-capability-cloud/commit/c1b1b9f236f2e3ca2c7820411e1ded2ee9cb64da))
* **dashboard:** the install page decodes photos on more browsers and keeps only the newest pick (N392) ([dcf740e](https://github.com/LamaSu/physical-capability-cloud/commit/dcf740ede37bb18b8c9ec84b36c958f9390fd3ed))
* **dashboard:** the install page scales a photo before sending it, and stops waiting after 90 seconds (N383) ([04d6806](https://github.com/LamaSu/physical-capability-cloud/commit/04d6806d53450ae5bfc6f9e54c3bfd1e8eda4520))
* **dashboard:** the install page scales a photo before sending it, and stops waiting after 90 seconds (N383) ([a140140](https://github.com/LamaSu/physical-capability-cloud/commit/a140140d65edddfa49437001d4fdb2af9afae622))
* **dashboard:** the static landing page's offer link reaches the public chat, and the setup tests close four gaps (N240) ([4af7c6d](https://github.com/LamaSu/physical-capability-cloud/commit/4af7c6dbd1b52a3991b39b4f2f76238fb7f93991))
* **fiat-ramp:** mock mode builds no live payment link ([7d80da0](https://github.com/LamaSu/physical-capability-cloud/commit/7d80da056df5c3b984ec19ca112a4a6579ef7ea2))
* **fiat-ramp:** mock mode builds no live payment link ([f494d17](https://github.com/LamaSu/physical-capability-cloud/commit/f494d1720658ef8f165cb0bf310b9ffd33a6a850))
* **gateway,dashboard:** 404 for a missing registration's detail, 410 for a deleted one at prove and reject ([184b436](https://github.com/LamaSu/physical-capability-cloud/commit/184b436cec795e720e778a93db4342513cb5ec95))
* **gateway,dashboard:** 404 for a missing registration's detail, 410 for a deleted one at prove and reject ([897d840](https://github.com/LamaSu/physical-capability-cloud/commit/897d840eb9f57f43aaab371bd42effe9b9fb0201))
* **gateway:** /summit sends only what a person submits (N536) ([04a1be3](https://github.com/LamaSu/physical-capability-cloud/commit/04a1be3ce11478f5840423fbed2915cde869ca71))
* **gateway:** a device moved to another kernel stops running on its old host and rechecks health ([3fa5221](https://github.com/LamaSu/physical-capability-cloud/commit/3fa52219bcc9b960c6629f3c394d0d712564a5c4))
* **gateway:** a device moved to another kernel stops running on its old host and rechecks health ([553f94b](https://github.com/LamaSu/physical-capability-cloud/commit/553f94b3540c05b61f83a4b13d3d2c1794463cfa))
* **gateway:** a settlement state string is one digit ([35607ef](https://github.com/LamaSu/physical-capability-cloud/commit/35607ef9859dff93ddf2567ab6e846b67d300c8b))
* **gateway:** a settlement state string is one digit ([ac2937c](https://github.com/LamaSu/physical-capability-cloud/commit/ac2937c5f73a04f9de6e0e1807369a908fe9a8d6))
* **gateway:** accept an agent's machine identification when firmware is unknown ([a0baa79](https://github.com/LamaSu/physical-capability-cloud/commit/a0baa79c869f7fbc54620d1f92ced2b03513e20d))
* **gateway:** accept an agent's machine identification when firmware is unknown ([4997364](https://github.com/LamaSu/physical-capability-cloud/commit/4997364288cdf0c6e1116cc793dac4ec9955e857))
* **gateway:** another publisher may fork a kit only under its open license, kept unchanged ([cf03e6b](https://github.com/LamaSu/physical-capability-cloud/commit/cf03e6bb0909e5d3dcef4aa42f3d59861b570d7e))
* **gateway:** another publisher may fork a kit only under its open license, kept unchanged ([e33f480](https://github.com/LamaSu/physical-capability-cloud/commit/e33f4809876be6d7c2313d51cb47da6a65497f48))
* **gateway:** answer an over-limit body with 413 ([938980b](https://github.com/LamaSu/physical-capability-cloud/commit/938980b37fc9b1d3db12ef7294900194af8a800e))
* **gateway:** answer an over-limit body with 413 ([a772e00](https://github.com/LamaSu/physical-capability-cloud/commit/a772e00559e30652053112b2582c4535fbd88564))
* **gateway:** bound device identification's model calls per process ([5f0a838](https://github.com/LamaSu/physical-capability-cloud/commit/5f0a838361f54d7337bbae0f3653bcc3da52901a))
* **gateway:** bound device identification's model calls per process ([7dfede0](https://github.com/LamaSu/physical-capability-cloud/commit/7dfede04adb6a7d08daafbae3899d4e5737ff8f8))
* **gateway:** buyer request matching skips capability listings whose listing has expired ([1914be3](https://github.com/LamaSu/physical-capability-cloud/commit/1914be383e43c0e686c6f8ab1754015839d28553))
* **gateway:** buyer request matching skips capability listings whose listing has expired ([7ab25e5](https://github.com/LamaSu/physical-capability-cloud/commit/7ab25e5b9622a177ff0cf948bdeac4822a34d73a))
* **gateway:** capability reads by id and request planning see only live listed capabilities ([1897192](https://github.com/LamaSu/physical-capability-cloud/commit/1897192efb37fc37eb3c2656b6dad7138f603248))
* **gateway:** capability reads by id and request planning see only live listed capabilities ([06d3990](https://github.com/LamaSu/physical-capability-cloud/commit/06d3990e924e464c32640ea58de9efe67134562e))
* **gateway:** capability types, kernel reads and kernel agent cards count only live listed capabilities ([4d9c7ce](https://github.com/LamaSu/physical-capability-cloud/commit/4d9c7ce611d2b8d7b084d8df8d547b00a79ff610))
* **gateway:** capability types, kernel reads and kernel agent cards count only live listed capabilities ([71dd8d9](https://github.com/LamaSu/physical-capability-cloud/commit/71dd8d91a62c08318e671c7212206b052f2ec296))
* **gateway:** compose direct planner offers only live listed capabilities outside demo mode ([3d002bd](https://github.com/LamaSu/physical-capability-cloud/commit/3d002bd09fe2907c4889f2c7f13a2336162ea3e1))
* **gateway:** compose direct planner offers only live listed capabilities outside demo mode ([e09947e](https://github.com/LamaSu/physical-capability-cloud/commit/e09947e4fc4636f073a7ed52b16f65eca360ded7))
* **gateway:** drive a job's escrow only after the escrow drive gate answers ([2c9cce5](https://github.com/LamaSu/physical-capability-cloud/commit/2c9cce540f81faf552b7c6bfdf0afa6a0841ff11))
* **gateway:** drive a job's escrow only after the escrow drive gate answers ([5218fdc](https://github.com/LamaSu/physical-capability-cloud/commit/5218fdcc1d2947448a921cee50b6f7743290d858))
* **gateway:** every machine registration records the caller's proven wallet as operator ([8d89fe8](https://github.com/LamaSu/physical-capability-cloud/commit/8d89fe897cf604dafb6adee096e62ac8e173c875))
* **gateway:** every machine registration records the caller's proven wallet as operator ([b6500aa](https://github.com/LamaSu/physical-capability-cloud/commit/b6500aa488f36ff7b6adfb3e8ae8e0e111e891d6))
* **gateway:** fail closed when evidence storage cannot start instead of using mock storage ([4625b97](https://github.com/LamaSu/physical-capability-cloud/commit/4625b97995d21615bfd763f71a5b261126acf2b7))
* **gateway:** fail closed when evidence storage cannot start instead of using mock storage ([3004bdf](https://github.com/LamaSu/physical-capability-cloud/commit/3004bdf5120f3e52e8e02e336eda7246e2cfc73d))
* **gateway:** gate the onboarding chat's tools, transcript reads, ids, model and rate ([22a2b7b](https://github.com/LamaSu/physical-capability-cloud/commit/22a2b7bf327636ce6bc067fecd62d917c40b346e))
* **gateway:** gate the onboarding chat's tools, transcript reads, ids, model and rate ([3584706](https://github.com/LamaSu/physical-capability-cloud/commit/3584706d52be829c528736a470254837e47b2c55))
* **gateway:** graph search retrieval and stats recheck the live capability listing outside demo mode ([7df3703](https://github.com/LamaSu/physical-capability-cloud/commit/7df3703446d905e54a1a390694e8f05f053b73e5))
* **gateway:** graph search retrieval and stats recheck the live capability listing outside demo mode ([89c7a38](https://github.com/LamaSu/physical-capability-cloud/commit/89c7a38e12f6b0b03c488426e1798e33c118d66f))
* **gateway:** graph search returns only live listed capabilities outside dev mode ([63069a1](https://github.com/LamaSu/physical-capability-cloud/commit/63069a18c92fb9d00274b27103cdacdcf2d08c4d))
* **gateway:** graph search returns only live listed capabilities outside dev mode ([7421869](https://github.com/LamaSu/physical-capability-cloud/commit/7421869a91564c2d1af9840c1c7e413c9bb22346))
* **gateway:** graph search serves no developer-registered graph data outside demo mode ([d3c02f5](https://github.com/LamaSu/physical-capability-cloud/commit/d3c02f577ce39fdbfe07b48792f1f120b59e4221))
* **gateway:** graph search serves no developer-registered graph data outside demo mode ([d33e67a](https://github.com/LamaSu/physical-capability-cloud/commit/d33e67ab42998954d6993c2bf32d055d6e1589b3))
* **gateway:** keep waitlist signup and admin read out of request logs, audit client fields and Sentry ([0bd5dd2](https://github.com/LamaSu/physical-capability-cloud/commit/0bd5dd25c30ea7cf73b26aed441f4e603f26ec30))
* **gateway:** keep waitlist signup and admin read out of request logs, audit client fields and Sentry ([645dffb](https://github.com/LamaSu/physical-capability-cloud/commit/645dffb187b36e6cb71db3dd7a4cc00d4f0658e5))
* **gateway:** kit host listing omits capabilities whose listing has expired ([0de10b4](https://github.com/LamaSu/physical-capability-cloud/commit/0de10b44ec142e57084aebf6657496276a8c903c))
* **gateway:** kit host listing omits capabilities whose listing has expired ([28bc0d0](https://github.com/LamaSu/physical-capability-cloud/commit/28bc0d0f34a134e667d7b11c64da7bf33193bf58))
* **gateway:** lapsed job offers leave every open feed, count and status read before the sweep ([6a53738](https://github.com/LamaSu/physical-capability-cloud/commit/6a537384685e2160d01f5f4af56921d2c5be0567))
* **gateway:** lapsed job offers leave every open feed, count and status read before the sweep ([b9de9aa](https://github.com/LamaSu/physical-capability-cloud/commit/b9de9aa188c5a448028aeb4ac7856676a1951230))
* **gateway:** make GET /api/agents/live/conversations and /messages admin-only ([4081aa3](https://github.com/LamaSu/physical-capability-cloud/commit/4081aa3741f7a7ea8cefd9a6d0219d9bc5b75859))
* **gateway:** moving a device to another kernel needs proof of the operator wallet on both kernels ([81f2562](https://github.com/LamaSu/physical-capability-cloud/commit/81f256269ef71b33f51f191ec0a309ce913baf39))
* **gateway:** moving a device to another kernel needs proof of the operator wallet on both kernels ([f4362e6](https://github.com/LamaSu/physical-capability-cloud/commit/f4362e677ad43baaee110f3797ed17b493494e86))
* **gateway:** offer and courier events, claims and edits check the caller's role ([dd960bd](https://github.com/LamaSu/physical-capability-cloud/commit/dd960bd1f371be86c6732389301fa91acc94d9e2))
* **gateway:** offer reads serve a public view, and the whole offer only to its parties ([434fc66](https://github.com/LamaSu/physical-capability-cloud/commit/434fc6690f88b1ce61187ffa69465b1261a8f9ef))
* **gateway:** offer reads serve a public view, and the whole offer only to its parties ([c7d7bef](https://github.com/LamaSu/physical-capability-cloud/commit/c7d7befb53a662fb517929a6e14b3395456f9239))
* **gateway:** one owner rule for a machine registration's writes and its discoverability ([cb1a85f](https://github.com/LamaSu/physical-capability-cloud/commit/cb1a85fdd429c434cba4b40cac13b01397b4a396))
* **gateway:** only a capability's kernel operator or the admin may refresh its heartbeat ([30b6b4e](https://github.com/LamaSu/physical-capability-cloud/commit/30b6b4e8c602c7bae61ae0da472aad6ccec7058d))
* **gateway:** only a capability's kernel operator or the admin may refresh its heartbeat ([0123d74](https://github.com/LamaSu/physical-capability-cloud/commit/0123d7439c1951cdd2a933cf288cad5604291ec2))
* **gateway:** only a kernel's operator or the admin may bind, move or health-check its devices ([a69d22b](https://github.com/LamaSu/physical-capability-cloud/commit/a69d22b6c8e12528dfec022b1335c557bd86e9d0))
* **gateway:** only a kernel's operator or the admin may bind, move or health-check its devices ([ea9ed09](https://github.com/LamaSu/physical-capability-cloud/commit/ea9ed09b58b6aca4454a1100ff4d6b3c83edda4d))
* **gateway:** proving a registration records evidence for review and activates nothing ([01047a3](https://github.com/LamaSu/physical-capability-cloud/commit/01047a3863fee0a60b71e80656558b8dc597e0f7))
* **gateway:** proving a registration records evidence for review and activates nothing ([3b5ecea](https://github.com/LamaSu/physical-capability-cloud/commit/3b5eceadb4c90883faf47830863826ec2d9a3a58))
* **gateway:** public capability discovery omits tenant-scoped listings outside their own tenant ([552a5ea](https://github.com/LamaSu/physical-capability-cloud/commit/552a5ea221f7bfdc0f23979b344c07998a47dd31))
* **gateway:** public capability discovery omits tenant-scoped listings outside their own tenant ([be07eb4](https://github.com/LamaSu/physical-capability-cloud/commit/be07eb44ed5ef02a1c056e4b88641eb86f34d18f))
* **gateway:** refuse a device-signed evidence document that is not a pcc-node.job-evidence/1 package ([d7fc0cf](https://github.com/LamaSu/physical-capability-cloud/commit/d7fc0cf22914117aea25efd5c806737009960166))
* **gateway:** refuse a device-signed evidence document that is not a pcc-node.job-evidence/1 package ([1d0f207](https://github.com/LamaSu/physical-capability-cloud/commit/1d0f207022228717191bdc2cfe72a46233025194))
* **gateway:** refuse an incomplete node job-evidence package, comparing the record text as received ([fc83536](https://github.com/LamaSu/physical-capability-cloud/commit/fc835369a0dcebc7a3aae2ee2c797a46546c5bb0))
* **gateway:** refuse an incomplete node job-evidence package, comparing the record text as received ([6a75aeb](https://github.com/LamaSu/physical-capability-cloud/commit/6a75aeb447f3f9a0d791899ee9b9270c3f186305))
* **gateway:** served capability requests carry requesterEmail and requesterWallet for the admin only ([53fab61](https://github.com/LamaSu/physical-capability-cloud/commit/53fab6104fc26baa96be502203783b7c0cc4f39a))
* **gateway:** served offers and courier jobs omit posterDid, postedBy and driverContact ([5a00a96](https://github.com/LamaSu/physical-capability-cloud/commit/5a00a96f2a75eb196067787be26c291e85c09c91))
* **gateway:** stop serving kit bindings made by a kernel's previous owner ([97b75fb](https://github.com/LamaSu/physical-capability-cloud/commit/97b75fb7a68a6c0d60e14dd8b839fc1e3c5980f3))
* **gateway:** stop serving kit bindings made by a kernel's previous owner ([9173b21](https://github.com/LamaSu/physical-capability-cloud/commit/9173b21c0a355c52b11c6afa7176778dc601a105))
* **gateway:** store one node-signed evidence package per job; return its receipt on redelivery ([9e35de2](https://github.com/LamaSu/physical-capability-cloud/commit/9e35de2b95928aae1415b71fcbd579ec8a16ab88))
* **gateway:** store one node-signed evidence package per job; return its receipt on redelivery ([dec9008](https://github.com/LamaSu/physical-capability-cloud/commit/dec9008f941f0b22e314faa3171ce9abf63365c7))
* **gateway:** the feature switch set entry takes one path segment (N400-A, fix 1) ([433df8b](https://github.com/LamaSu/physical-capability-cloud/commit/433df8b76ab09841cc98abcdd895031bc486fad1))
* **gateway:** the whole operator policy for the kernel's owner and the admin, the emergency stop alone for everyone else ([e024a00](https://github.com/LamaSu/physical-capability-cloud/commit/e024a0098e310b3076be468951495c7e332b782e))
* **hosted-agent:** tests stop writing feedback rows into the repository ([c069d9b](https://github.com/LamaSu/physical-capability-cloud/commit/c069d9bc6c26ae84d8b14624a579d955ec451a33))
* **hosted-agent:** tests stop writing feedback rows into the repository ([2ce47c2](https://github.com/LamaSu/physical-capability-cloud/commit/2ce47c2de19bf6a12aa2e43eee7db348b84f523d))
* **kernel:** refuse a run whose assurance tier is not 0, 1, 2 or 3 before any device command ([b20f146](https://github.com/LamaSu/physical-capability-cloud/commit/b20f1462f77a27cce45d2ac3b5e6da5f4653b594))
* **kernel:** refuse a run whose assurance tier is not 0, 1, 2 or 3 before any device command ([3c4f800](https://github.com/LamaSu/physical-capability-cloud/commit/3c4f800eaefe19c1d9137af8b434fb74844122a8))
* **onboard-kit:** make the generated project type-check against the spec ([671dbc4](https://github.com/LamaSu/physical-capability-cloud/commit/671dbc4ca8aae106abe8e9121cbf0e934eb32ec4))
* **onboard-kit:** make the generated project type-check against the spec ([a38d267](https://github.com/LamaSu/physical-capability-cloud/commit/a38d267a4bcd961b3678ed03ef8801a759ed1d23))
* **onboard-kit:** refuse extra keys and non-finite bounds in parameter overrides ([6208319](https://github.com/LamaSu/physical-capability-cloud/commit/6208319dad4b09f744477762102e444fb3bf4b5a))
* **onboard-kit:** refuse key-shaped wallet names and drop URL userinfo ([abb5500](https://github.com/LamaSu/physical-capability-cloud/commit/abb55008199af49786bd5ab077a9e8937c8ade62))
* **pages:** show a paused feature's own message on the public pages (N400-C1) ([824658a](https://github.com/LamaSu/physical-capability-cloud/commit/824658ab76cd17b3c9fb76c0f79565f43136c8cb))
* **pages:** show a paused feature's own message on the public pages (N400-C1) ([29d2c3a](https://github.com/LamaSu/physical-capability-cloud/commit/29d2c3a0cd49b0c177b09cc89a68415c2618047f))
* **pcc-node:** a host stop survives a restart and keeps the loop from claiming until cleared ([ea2b9e2](https://github.com/LamaSu/physical-capability-cloud/commit/ea2b9e26ddc1325fbcf0905eccbc71dc59d76b5e))
* **pcc-node:** a host stop survives a restart and keeps the loop from claiming until cleared ([73226c8](https://github.com/LamaSu/physical-capability-cloud/commit/73226c865f1d1ba7a45d9b25ffea995193fd4744))
* **pcc-node:** allow only the platform calls that start no process ([149b028](https://github.com/LamaSu/physical-capability-cloud/commit/149b028a502c1ad269c16c2346c9a1814a0f24c2))
* **pcc-node:** cancel one named run without carrying it, re-check before the start, send the device stop ([c6f5560](https://github.com/LamaSu/physical-capability-cloud/commit/c6f55606bc3c101aff3778bd8fcd0460fcd69854))
* **pcc-node:** cancel one named run without carrying it, re-check before the start, send the device stop ([79e8b13](https://github.com/LamaSu/physical-capability-cloud/commit/79e8b138e371e72ee5096c45db0f4a55ca97f2de))
* **pcc-node:** claim only on a clear gateway stop and report only confirmed lease time ([3ff4d00](https://github.com/LamaSu/physical-capability-cloud/commit/3ff4d0018910c2a540da06bb7bfb18c883ab603e))
* **pcc-node:** claim only on a clear gateway stop and report only confirmed lease time ([c7aeb81](https://github.com/LamaSu/physical-capability-cloud/commit/c7aeb81daadf9a09638283064f98db6293938162))
* **pcc-node:** count job evidence as stored only on a receipt naming the job and exact package hash ([e8eecb3](https://github.com/LamaSu/physical-capability-cloud/commit/e8eecb3b084a092cd71aa584435f23beb1a202b2))
* **pcc-node:** count job evidence as stored only on a receipt naming the job and exact package hash ([c8e8ffd](https://github.com/LamaSu/physical-capability-cloud/commit/c8e8ffd40019207c6cdb10ba64f06e1ccdce6134))
* **pcc-node:** keep platform lookups and the off-Linux path from starting processes ([a66ed19](https://github.com/LamaSu/physical-capability-cloud/commit/a66ed19cb45d36ba0c19573aa3ee1bb9282e386a))
* **pcc-node:** name the package so a clean copy builds a wheel that imports outside the tree ([19c3a3c](https://github.com/LamaSu/physical-capability-cloud/commit/19c3a3c3abd6913044530989f52c53a06d2e5952))
* **pcc-node:** name the package so a clean copy builds a wheel that imports outside the tree ([dc4cbbb](https://github.com/LamaSu/physical-capability-cloud/commit/dc4cbbba8373dc801d4ee17ff21ef6e3a77c9159))
* **pcc-node:** pin every served and documented install line to a commit with the full package ([3bc8dc8](https://github.com/LamaSu/physical-capability-cloud/commit/3bc8dc8b6718961e97ca61d888e5a5711d194e91))
* **pcc-node:** pin every served and documented install line to a commit with the full package ([27e9ffd](https://github.com/LamaSu/physical-capability-cloud/commit/27e9ffd2f3c009d416e6399bd08b84e92c9c597a))
* **pcc-node:** re-check the emergency stop after the start record, just before the device call ([05cf915](https://github.com/LamaSu/physical-capability-cloud/commit/05cf915998938fe18ebfe66d885347f8d822b6db))
* **pcc-node:** re-check the emergency stop after the start record, just before the device call ([caea0ef](https://github.com/LamaSu/physical-capability-cloud/commit/caea0ef381b930ee1fc7251fd30afb23d5c17235))
* **pcc-node:** re-check the loop's stop after the start record, just before the device call ([6f49519](https://github.com/LamaSu/physical-capability-cloud/commit/6f495192d0f3660013294a609bbc0cccc5b3b4fd))
* **pcc-node:** re-check the loop's stop after the start record, just before the device call ([6365ca4](https://github.com/LamaSu/physical-capability-cloud/commit/6365ca48d4af5f51157ebb5a8d643cee3d4b368e))
* **pcc-node:** re-check the loop's stop inside the device hold before running a claimed job ([1d4c558](https://github.com/LamaSu/physical-capability-cloud/commit/1d4c5582dea5bae827769ef360cde6105e402e01))
* **pcc-node:** re-check the loop's stop inside the device hold before running a claimed job ([f290cc8](https://github.com/LamaSu/physical-capability-cloud/commit/f290cc85705c15c78cf780bbacb90cbbee31e875))
* **pcc-node:** redeliver kept evidence before each claim and never reclaim a job it holds ([f34304a](https://github.com/LamaSu/physical-capability-cloud/commit/f34304ae313eb9b79b0de7422de27ea842b98c6d))
* **pcc-node:** redeliver kept evidence before each claim and never reclaim a job it holds ([d27b96f](https://github.com/LamaSu/physical-capability-cloud/commit/d27b96f32733efd57d56f5e50b3b451553a2d205))
* **pcc-node:** test control characters by code point; a stopped provision step keeps its shell (N400-C4, fix 1) ([c7a3fbb](https://github.com/LamaSu/physical-capability-cloud/commit/c7a3fbb21c9de678711cc7494ed0b283c697dd9a))
* **reputation:** a composition with a failed step keeps no completion credit ([2c32a6a](https://github.com/LamaSu/physical-capability-cloud/commit/2c32a6a7e1770671eff342fa76b96f6eef55e1f5))
* **reputation:** a composition with a failed step keeps no completion credit ([bbff49e](https://github.com/LamaSu/physical-capability-cloud/commit/bbff49ee240d71975ce6e36368430f8443099828))
* **reputation:** a kernel with no operator gets no measured composition score ([0c89363](https://github.com/LamaSu/physical-capability-cloud/commit/0c89363bd23cab6d86d210a55de00e11a3752865))
* **reputation:** a kernel with no operator gets no measured composition score ([471c916](https://github.com/LamaSu/physical-capability-cloud/commit/471c91606d90927a582aeef1975573bd8dfc7343))
* **reputation:** applyDelta records no row or delta for an unowned id ([d77235f](https://github.com/LamaSu/physical-capability-cloud/commit/d77235f0f4a856ad0f88f7f0234623907f6c82ec))
* **reputation:** applyDelta records no row or delta for an unowned id ([e86a0ea](https://github.com/LamaSu/physical-capability-cloud/commit/e86a0ea463065d7e61f429b94ded49c99fe6f578))
* **reputation:** composition finalize credits no reputation to an unowned operator ([6528866](https://github.com/LamaSu/physical-capability-cloud/commit/6528866d36466a55cda62a1acd7924a18d7e122c))
* **reputation:** composition finalize credits no reputation to an unowned operator ([a45b34b](https://github.com/LamaSu/physical-capability-cloud/commit/a45b34b9aff39b92308daed8197efae3e5a15bfd))
* **reputation:** dispute resolution credits no reputation to an unowned agent ([1626afc](https://github.com/LamaSu/physical-capability-cloud/commit/1626afce1ab904e3cc69c5f059b11720caeb0d8c))
* **reputation:** dispute resolution credits no reputation to an unowned agent ([19d1435](https://github.com/LamaSu/physical-capability-cloud/commit/19d14357e95a866a9139892a1fdf27a74a9605fa))
* **reputation:** leaderboard and per-agent read never surface or create a score for an unowned id ([11f826f](https://github.com/LamaSu/physical-capability-cloud/commit/11f826f88e83f9c5a952ba6ac0e83e70d34d53db))
* **reputation:** leaderboard and per-agent read never surface or create a score for an unowned id ([2376f6c](https://github.com/LamaSu/physical-capability-cloud/commit/2376f6cefddf51a047593ac29377ad29576c4e92))
* **reputation:** profile of an unowned id with no kernel is not found and never measured ([58c6bb1](https://github.com/LamaSu/physical-capability-cloud/commit/58c6bb1b3520bea486133f355ee651fb45f49d23))
* **reputation:** profile of an unowned id with no kernel is not found and never measured ([bba9ec7](https://github.com/LamaSu/physical-capability-cloud/commit/bba9ec7675b4e4c979170f6f440c480577ccdfab))
* **reputation:** the profile reads the operator's composition record and ignores placeholder rows ([e08159b](https://github.com/LamaSu/physical-capability-cloud/commit/e08159b87565226b7e7b966a9250b08acaf693ba))
* **reputation:** the profile reads the operator's composition record and ignores placeholder rows ([2c8d974](https://github.com/LamaSu/physical-capability-cloud/commit/2c8d974d340ebd9064ae43435364cffa28c6c1a0))
* **setup:** machine identification refusals lead to manual correction without extra calls ([707972c](https://github.com/LamaSu/physical-capability-cloud/commit/707972cda62d5f9631325750ceb3d92541bcd415))
* **setup:** machine identification refusals lead to manual correction without extra calls ([e0391d1](https://github.com/LamaSu/physical-capability-cloud/commit/e0391d1ca4d5b0c1e602ed9634b86d9381a15619))
* **spec:** 7 csd functions read optional fields as own only (N503 P1) ([d71fc50](https://github.com/LamaSu/physical-capability-cloud/commit/d71fc50d01ed2513420f879acf03e922c35653b0))
* **spec:** 7 csd functions read optional fields as own only (N503 P1) ([f8b7e27](https://github.com/LamaSu/physical-capability-cloud/commit/f8b7e2744cddc3927cdde5f85b616d3f284a5b51))
* **spec:** a hole in a tier's primitives no longer reads a prototype (N508) ([6c31d32](https://github.com/LamaSu/physical-capability-cloud/commit/6c31d32db17b9bdd1f741349cab8a7faf066df25))
* **spec:** bind handoff signatures to job and role, reject malformed handoff input per edge ([a655bb3](https://github.com/LamaSu/physical-capability-cloud/commit/a655bb3452815ee2031d22406c66a0bec660e6b0))
* **spec:** bind handoff signatures to job and role, reject malformed handoff input per edge ([b60b190](https://github.com/LamaSu/physical-capability-cloud/commit/b60b19090f82d7fb9740107ed9ae76b694124440))
* **spec:** check every declaration level and read intervention input once ([a8820ce](https://github.com/LamaSu/physical-capability-cloud/commit/a8820cecdce25ada202404118094f32142ac0074))
* **spec:** check the choices' length before the typed data copies them ([ebfa716](https://github.com/LamaSu/physical-capability-cloud/commit/ebfa716f8a4f5e5ff812278b2a828860b10ad8cf))
* **spec:** copy typed data and judge values from own descriptors ([26311a4](https://github.com/LamaSu/physical-capability-cloud/commit/26311a4b0af2be0a66cbb2f5da99b87d55c9fed3))
* **spec:** correct six lines that still say receipt.kernel_signed depends on ident.registered_key (N403) ([932bfb9](https://github.com/LamaSu/physical-capability-cloud/commit/932bfb9d0d8e343a76fcf59c6bba8399754e849b))
* **spec:** correct the text that still says receipt.kernel_signed depends on ident.registered_key (N403) ([2625e0b](https://github.com/LamaSu/physical-capability-cloud/commit/2625e0b8ce5089dbd3c20449e9a1a2e8886847cb))
* **spec:** evidence reads options as own only (N503 P5) ([57ae89c](https://github.com/LamaSu/physical-capability-cloud/commit/57ae89c80a0c06984e67ec283fbb2318b43c7d83))
* **spec:** evidence reads options as own only (N503 P5) ([bc89f53](https://github.com/LamaSu/physical-capability-cloud/commit/bc89f53064e951afb058830e3302b6085f68e6c0))
* **spec:** funding reads optional option fields as own only (N503 P3) ([45942b1](https://github.com/LamaSu/physical-capability-cloud/commit/45942b11ea62ab841788c5367165469c9a6cf151))
* **spec:** funding reads optional option fields as own only (N503 P3) ([991a490](https://github.com/LamaSu/physical-capability-cloud/commit/991a4908f4baf7f23e26078573e69d4a805104ac))
* **spec:** refuse noncommercial licenses and repeated dependency edges in contribution rights ([2de8fd4](https://github.com/LamaSu/physical-capability-cloud/commit/2de8fd4bfbe23a0e9a19160e604cdcdd1289b8c6))
* **spec:** refuse noncommercial licenses and repeated dependency edges in contribution rights ([ceca3de](https://github.com/LamaSu/physical-capability-cloud/commit/ceca3de8743b7eee193fe5ee00e92479550f01b0))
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
* **adk:** adapter guide checklist requires a fresh attempt before idle counts as done ([f9a3688](https://github.com/LamaSu/physical-capability-cloud/commit/f9a36885a51aa56bfd8dc0530a8cad1be8735a7e))
* **adk:** adapter guide checklist requires a fresh attempt before idle counts as done ([23e81f7](https://github.com/LamaSu/physical-capability-cloud/commit/23e81f727b576f09a47cdbcf5a10ebf6c91be616))
* **adk:** guide to binding machine-native files to a kit ([82ae62f](https://github.com/LamaSu/physical-capability-cloud/commit/82ae62f4edba81dde0114cc1709f0a6e07510acd))
* **adk:** guide to binding machine-native files to a kit ([73f4b65](https://github.com/LamaSu/physical-capability-cloud/commit/73f4b65016a5b9c662abb675ebab78fc2ff8e4fc))
* **adk:** HTTP example paragraph requires a live observation before idle completes ([01ffae1](https://github.com/LamaSu/physical-capability-cloud/commit/01ffae16453dab72eb9faf4c23ec2d0eac9c98ae))
* **adk:** HTTP example paragraph requires a live observation before idle completes ([55d50e0](https://github.com/LamaSu/physical-capability-cloud/commit/55d50e0ea3d71253dc39cfe4e6f95807e0f63af7))
* **adk:** write the ADK's three guides: where to start, adapters, and the user's side ([fbcb2fe](https://github.com/LamaSu/physical-capability-cloud/commit/fbcb2fe0c66d021c9203e1001468ba2b6d9c706a))
* **adk:** write the ADK's three guides: where to start, adapters, and the user's side ([70cf71f](https://github.com/LamaSu/physical-capability-cloud/commit/70cf71fdffc1699ab4a67f4c7d1bec85654aa6c6))
* **agent-pack:** drop posterDid from the JobOffer shape ([035037c](https://github.com/LamaSu/physical-capability-cloud/commit/035037ce0fe43187d52b674c97b6a5f1f6df6eb6))
* **agent-pack:** make idempotencyKey a random per-order token ([ecb84bc](https://github.com/LamaSu/physical-capability-cloud/commit/ecb84bcaa724d3579e57985ca957a074a3ce14bb))
* **agent-pack:** make idempotencyKey a random per-order token ([f92efd5](https://github.com/LamaSu/physical-capability-cloud/commit/f92efd5443050e802f90bc90de9f90f87ad0d496))
* **agent-pack:** say which readers get an offer's requirements whole ([777ce76](https://github.com/LamaSu/physical-capability-cloud/commit/777ce760a919446edb4222c6a7fd74b676235f73))
* apply the review's sentence fixes to the identity page ([1b1efd7](https://github.com/LamaSu/physical-capability-cloud/commit/1b1efd7a7f7f502584511192dcebb492eae917cb))
* **dashboard:** agent instructions say key creation is paused ([844e3cc](https://github.com/LamaSu/physical-capability-cloud/commit/844e3cc7cb78f348e7ba14d88ab6330474ee2f8f))
* **dashboard:** agent instructions say key creation is paused ([0669b2a](https://github.com/LamaSu/physical-capability-cloud/commit/0669b2a17ef7b80941bc201d1e72881317cc3974))
* **dashboard:** explain the verified-run line ([bfd2626](https://github.com/LamaSu/physical-capability-cloud/commit/bfd262612f923fe01c722556e2a595c00586f810))
* **dashboard:** explain the verified-run line ([25a5985](https://github.com/LamaSu/physical-capability-cloud/commit/25a598530d64df50bb27d1ba36413dfea90645ee))
* mark six statements on the identity page as adopted 2026-12-08 ([5107cc2](https://github.com/LamaSu/physical-capability-cloud/commit/5107cc2c9062d57c0ef33bd76ede00431d29493d))
* **onboard-kit:** match the guide's examples to the generated project ([1121cee](https://github.com/LamaSu/physical-capability-cloud/commit/1121cee248e961d103975acc23ec5aaa9c95ca4d))
* point six files at the current repository link ([89a3d96](https://github.com/LamaSu/physical-capability-cloud/commit/89a3d963c88beae98b13a640d228a9319a75ef00))
* point six files at the current repository link ([71c54e6](https://github.com/LamaSu/physical-capability-cloud/commit/71c54e60498998674bedce9c55af1ab852d5d1a6))
* **runbook:** add the stored-stop check, and test the drill ([10c2e5b](https://github.com/LamaSu/physical-capability-cloud/commit/10c2e5bacef36dae3eb751499605b43f6cc137cb))
* **runbook:** check that the stop was stored, and leave it set ([fd7e658](https://github.com/LamaSu/physical-capability-cloud/commit/fd7e65832abe05b4193897ebcdc677c89a145abd))
* **runbook:** check that the stop was stored, leave it set, and test the drill ([c783362](https://github.com/LamaSu/physical-capability-cloud/commit/c7833623f3c079c9f3665dde40308cc8d93418b0))
* **starter:** runbook identifies with the agent's own model ([9a5eed4](https://github.com/LamaSu/physical-capability-cloud/commit/9a5eed4db06d36520973c69b40653c5fd7165689))
* **starter:** runbook identifies with the agent's own model ([b30349e](https://github.com/LamaSu/physical-capability-cloud/commit/b30349ed6fba62b9109293870366f3bfb0dce6b5))
* **whitepaper:** keep one served source and apply five line edits ([1768e9c](https://github.com/LamaSu/physical-capability-cloud/commit/1768e9c016a1083b8228c9303e32dd3818b1fc22))
* **whitepaper:** keep one served source and apply five line edits ([d52c28a](https://github.com/LamaSu/physical-capability-cloud/commit/d52c28a174c03098cfa9a63ce2cf7427ac36fd97))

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
