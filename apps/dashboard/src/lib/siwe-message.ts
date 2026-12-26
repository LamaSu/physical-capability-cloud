/**
 * Build an EIP-4361 SIWE message string.
 * See https://eips.ethereum.org/EIPS/eip-4361
 *
 * The Chain ID is the chain the wallet is on. The gateway compares it only for a contract
 * wallet, whose signature it checks on its own sign-in chain; a plain wallet signs in from any chain.
 */
export function buildSiweMessage(params: {
  domain: string;
  address: string;
  statement: string;
  uri: string;
  version: string;
  chainId: number;
  nonce: string;
  issuedAt: string;
}): string {
  return [
    `${params.domain} wants you to sign in with your Ethereum account:`,
    params.address,
    "",
    params.statement,
    "",
    `URI: ${params.uri}`,
    `Version: ${params.version}`,
    `Chain ID: ${params.chainId}`,
    `Nonce: ${params.nonce}`,
    `Issued At: ${params.issuedAt}`,
  ].join("\n");
}
