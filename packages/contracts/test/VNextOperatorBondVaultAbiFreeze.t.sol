// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {VNextOperatorBondVault} from "../src/VNextOperatorBondVault.sol";

contract FrozenBondImplementation {
    function USDC() external pure returns (address) { return address(12); }
}

contract FrozenBondFactory {
    address public immutable implementation = address(new FrozenBondImplementation());
}

/// @dev These wire literals are shared with the TypeScript ABI freeze cells.
contract VNextOperatorBondVaultAbiFreezeTest is Test {
    VNextOperatorBondVault internal vault;

    function setUp() public {
        vault = new VNextOperatorBondVault(address(new FrozenBondFactory()), address(12));
    }

    function test_L9_FunctionSelectors() public view {
        assertEq(VNextOperatorBondVault.post.selector, bytes4(0xa12e2f13), "post");
        assertEq(VNextOperatorBondVault.recordCovered.selector, bytes4(0xce119d4f), "recordCovered");
        assertEq(VNextOperatorBondVault.withdrawUnfunded.selector, bytes4(0xaa42afa6), "withdrawUnfunded");
        assertEq(VNextOperatorBondVault.settle.selector, bytes4(0x987757dd), "settle");
        assertEq(VNextOperatorBondVault.discharge.selector, bytes4(0x0231853a), "discharge");
        assertEq(VNextOperatorBondVault.bondIdOf.selector, bytes4(0x17b277e1), "bondIdOf");
        assertEq(VNextOperatorBondVault.bondOf.selector, bytes4(0x0fb585ba), "bondOf");
        assertEq(VNextOperatorBondVault.coveredOf.selector, bytes4(0xfc72d5a9), "coveredOf");
        assertEq(VNextOperatorBondVault.isRecorded.selector, bytes4(0x478910de), "isRecorded");
        assertEq(vault.paidOf.selector, bytes4(0xd094e7cf), "paidOf");
        assertEq(vault.owedOf.selector, bytes4(0x228db984), "owedOf");
        assertEq(vault.FACTORY.selector, bytes4(0x2dd31000), "FACTORY");
        assertEq(vault.TOKEN.selector, bytes4(0x82bfefc8), "TOKEN");
        assertEq(vault.MAX_COVERED.selector, bytes4(0x2afe0422), "MAX_COVERED");
    }

    function test_L9_EventTopics() public pure {
        assertEq(VNextOperatorBondVault.Posted.selector, bytes32(0x37e0413dc249d6d834859634556ec8031b49ae4b230403fed158970df75819c1), "Posted");
        assertEq(VNextOperatorBondVault.Recorded.selector, bytes32(0xba2925d31b8b65e1ec395650a2df2746e4527adf5656846d90e42919973d9ef6), "Recorded");
        assertEq(VNextOperatorBondVault.Withdrawn.selector, bytes32(0x44654674e66e9e53d34afdf3e9513fb94b4c8b946e980d6958ef4e6a37a153e3), "Withdrawn");
        assertEq(VNextOperatorBondVault.Settled.selector, bytes32(0xc8711ed99902f356a6835a99e3aa12011c125fecbfaeeb7098f7991d62125464), "Settled");
        assertEq(VNextOperatorBondVault.Owed.selector, bytes32(0x7393c924ac30f9256e6cebcfb78841b1e7ef11bf8b09d87c2257b32b8063c979), "Owed");
        assertEq(VNextOperatorBondVault.Discharged.selector, bytes32(0xebc9dd9ee20ae85c918950db4be92a331cbce62314901e1b7da4ad4f9d97f06a), "Discharged");
    }

    function test_L9_ErrorSelectors() public pure {
        assertEq(VNextOperatorBondVault.ZeroFactory.selector, bytes4(0x00821e6f), "ZeroFactory");
        assertEq(VNextOperatorBondVault.ZeroToken.selector, bytes4(0xad1991f5), "ZeroToken");
        assertEq(VNextOperatorBondVault.TokenMismatch.selector, bytes4(0x936bb5ad), "TokenMismatch");
        assertEq(VNextOperatorBondVault.ReentrantCall.selector, bytes4(0x37ed32e8), "ReentrantCall");
        assertEq(VNextOperatorBondVault.ZeroAmount.selector, bytes4(0x1f2a2005), "ZeroAmount");
        assertEq(VNextOperatorBondVault.TooManyCovered.selector, bytes4(0x06dd1f34), "TooManyCovered");
        assertEq(VNextOperatorBondVault.BondAlreadyExists.selector, bytes4(0xf948ba90), "BondAlreadyExists");
        assertEq(VNextOperatorBondVault.BondNotFound.selector, bytes4(0x6626fb63), "BondNotFound");
        assertEq(VNextOperatorBondVault.BondClosed.selector, bytes4(0xaa505e6a), "BondClosed");
        assertEq(VNextOperatorBondVault.IndexOutOfBounds.selector, bytes4(0x4e23d035), "IndexOutOfBounds");
        assertEq(VNextOperatorBondVault.AlreadyRecorded.selector, bytes4(0x103b4afe), "AlreadyRecorded");
        assertEq(VNextOperatorBondVault.MainAlreadyFunded.selector, bytes4(0xff4ac519), "MainAlreadyFunded");
        assertEq(VNextOperatorBondVault.CoveredNotFactoryFunded.selector, bytes4(0xf1f749ad), "CoveredNotFactoryFunded");
        assertEq(VNextOperatorBondVault.CoveredPayerMismatch.selector, bytes4(0xf3dfc00b), "CoveredPayerMismatch");
        assertEq(VNextOperatorBondVault.CoveredUnitMissing.selector, bytes4(0x4d02d3e5), "CoveredUnitMissing");
        assertEq(VNextOperatorBondVault.FundingWindowOpen.selector, bytes4(0x88a5e813), "FundingWindowOpen");
        assertEq(VNextOperatorBondVault.BackedUnitFunded.selector, bytes4(0x6e2b3d48), "BackedUnitFunded");
        assertEq(VNextOperatorBondVault.MainNotFunded.selector, bytes4(0x564439ec), "MainNotFunded");
        assertEq(VNextOperatorBondVault.BackedUnitMissing.selector, bytes4(0xd8ffe554), "BackedUnitMissing");
        assertEq(VNextOperatorBondVault.MainStillLive.selector, bytes4(0x7506afd2), "MainStillLive");
        assertEq(VNextOperatorBondVault.CoveredStillLive.selector, bytes4(0x0e10aed2), "CoveredStillLive");
        assertEq(VNextOperatorBondVault.WrongPullDelta.selector, bytes4(0xb7852e39), "WrongPullDelta");
        assertEq(VNextOperatorBondVault.BalanceReadFailed.selector, bytes4(0x90156b69), "BalanceReadFailed");
        assertEq(VNextOperatorBondVault.InsufficientLocalBalance.selector, bytes4(0xf1e41f49), "InsufficientLocalBalance");
        assertEq(VNextOperatorBondVault.ContradictoryTokenState.selector, bytes4(0x04d08819), "ContradictoryTokenState");
        assertEq(VNextOperatorBondVault.NonCanonicalTransferReturn.selector, bytes4(0xc6321e94), "NonCanonicalTransferReturn");
        assertEq(VNextOperatorBondVault.WrongTransferDelta.selector, bytes4(0xbc41bb0a), "WrongTransferDelta");
        assertEq(VNextOperatorBondVault.InvalidRecipient.selector, bytes4(0x9c8d2cd2), "InvalidRecipient");
        assertEq(VNextOperatorBondVault.NothingOwed.selector, bytes4(0x797dba54), "NothingOwed");
        assertEq(VNextOperatorBondVault.ClaimStillUnpayable.selector, bytes4(0x37782a2e), "ClaimStillUnpayable");
    }

    function test_L9_BondId() public view {
        assertEq(vault.bondIdOf(address(1), bytes32(uint256(2)), address(3)), bytes32(0x6e0c627900b24bd432fe7b1f713f1b0744091a646a9fe4a65a18dfed21f2949c));
    }

    function test_L9_BondAnswerLayout() public pure {
        VNextOperatorBondVault.Bond memory b = VNextOperatorBondVault.Bond({
            escrow: address(1), unitId: bytes32(uint256(2)), depositor: address(3), payer: address(4),
            policyKey: bytes32(uint256(5)), amount: 6, fundBy: 7, closed: true
        });
        assertEq(abi.encode(b), hex"00000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000300000000000000000000000000000000000000000000000000000000000000040000000000000000000000000000000000000000000000000000000000000005000000000000000000000000000000000000000000000000000000000000000600000000000000000000000000000000000000000000000000000000000000070000000000000000000000000000000000000000000000000000000000000001");
    }

    function test_L9_CoveredAnswerLayout() public pure {
        VNextOperatorBondVault.Covered[] memory covered = new VNextOperatorBondVault.Covered[](2);
        covered[0] = VNextOperatorBondVault.Covered(address(9), bytes32(uint256(10)));
        covered[1] = VNextOperatorBondVault.Covered(address(11), bytes32(uint256(12)));
        assertEq(abi.encode(covered), hex"000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000009000000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000b000000000000000000000000000000000000000000000000000000000000000c");
    }
}
