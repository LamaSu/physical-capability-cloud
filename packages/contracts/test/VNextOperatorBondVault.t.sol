// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {stdStorage} from "forge-std/StdStorage.sol";
import {Vm} from "forge-std/Vm.sol";
import {VNextSettlementEscrowTest, MockToken, MockOracleAttester} from "./VNextSettlementEscrow.t.sol";
import {VNextOperatorBondVault} from "../src/VNextOperatorBondVault.sol";
import {VNextSettlementEscrow} from "../src/VNextSettlementEscrow.sol";
import {VNextSettlementEscrowFactory} from "../src/VNextSettlementEscrowFactory.sol";
import {VNextSettlementLib, PolicyIdentity, UnitState} from "../src/libraries/VNextSettlementLib.sol";
import {IERC20} from "../src/interfaces/IERC20.sol";
import {IOracleAttester} from "../src/interfaces/IOracleAttester.sol";
import {Fixed2of3O5Attester} from "../src/attesters/Fixed2of3O5Attester.sol";
import {
    O5Verdict,
    O5Assertion,
    O5Adjudication,
    O5AdjudicationRecord,
    O5_ADJ_ROLE_APPEAL,
    O5_ADJ_ROLE_EMERGENCY,
    O5_ADJ_UPHOLD,
    O5_ADJ_OVERTURN
} from "../src/O5Types.sol";
import {VNextReadLens} from "./helpers/VNextReadLens.sol";

using VNextReadLens for VNextSettlementEscrow;

/// @dev Only the refusal of the selected recipient changes; other legs still execute normally.
contract BondRecipientToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => bool) public refused;
    address[] public recipients;
    uint256[] public amounts;
    uint8 public mode;
    mapping(address => uint8) public recipientMode;
    address public callback;
    bytes public callbackData;
    bool public callbackSucceeded;
    bytes4 public callbackError;
    bool public callbackClosed;
    uint256 public callbackPaid;
    bytes32 public observedBond;
    address public observedEscrow;
    bytes32 public observedUnit;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address, uint256) external pure returns (bool) {
        return true;
    }

    function refuse(address to, bool value) external {
        refused[to] = value;
    }

    function setMode(uint8 value) external {
        mode = value;
    }

    function setRecipientMode(address recipient, uint8 value) external {
        recipientMode[recipient] = value;
    }

    function resetLog() external {
        delete recipients;
        delete amounts;
    }

    function logLength() external view returns (uint256) {
        return recipients.length;
    }

    function setCallback(address target, bytes calldata data, bytes32 bond, address escrow, bytes32 unit) external {
        callback = target;
        callbackData = data;
        observedBond = bond;
        observedEscrow = escrow;
        observedUnit = unit;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        balanceOf[from] -= amount;
        balanceOf[to] += mode == 4 ? amount - 1 : amount;
        if (callback != address(0)) _callback();
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (refused[to]) revert("recipient refused");
        if (callback != address(0)) {
            VNextOperatorBondVault v = VNextOperatorBondVault(callback);
            callbackClosed = v.bondOf(observedBond).closed;
            callbackPaid = v.paidOf(observedEscrow, observedUnit);
            _callback();
        }
        uint8 m = recipientMode[to] == 0 ? mode : recipientMode[to];
        if (m == 1) return false;
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += m == 2 ? amount - 1 : amount;
        recipients.push(to);
        amounts.push(amount);
        if (m == 3) return false;
        if (m == 5) assembly { return(0, 0) }
        if (m == 6) {
            assembly {
                mstore(0, 2)
                return(0, 32)
            }
        }
        if (m == 7) {
            assembly {
                mstore(0, 1)
                return(0, 1)
            }
        }
        return true;
    }

    function _callback() internal {
        bytes memory result;
        (callbackSucceeded, result) = callback.call(callbackData);
        if (result.length >= 4) callbackError = bytes4(result);
    }
}

/// @dev Echoes a real funded escrow's identity without being the factory's funded address.
contract BondLookalike {
    address public immutable payer;
    address public immutable operator;
    bytes32 public immutable jobIdHash;

    constructor(address payer_, address operator_, bytes32 job_) {
        payer = payer_;
        operator = operator_;
        jobIdHash = job_;
    }

    function unitExists(bytes32) external pure returns (bool) {
        return true;
    }
}

contract VNextOperatorBondVaultTest is VNextSettlementEscrowTest {
    VNextOperatorBondVault internal vault;
    BondRecipientToken internal recipientToken;
    Fixed2of3O5Attester internal realPrimary;
    Fixed2of3O5Attester internal realEscalation;
    address internal depositor = makeAddr("bond depositor");
    address internal stranger = makeAddr("bond relayer");
    uint256 internal constant G = 100e6;
    uint256 internal constant F = 7e6;
    uint16 internal constant BPS = 700;
    uint256 internal constant CW = VNextSettlementLib.CHALLENGE_WINDOW;
    uint256 internal constant AW = VNextSettlementLib.APPEAL_WINDOW;
    uint256 internal constant BW = VNextSettlementLib.BACKUP_WINDOW;
    uint256 internal constant EW = VNextSettlementLib.EMERGENCY_REVIEW_WINDOW;
    address internal constant SINK = VNextSettlementLib.BURN_SINK;

    struct Plan {
        PolicyIdentity p;
        VNextSettlementEscrow.UnitConfig[] cfg;
        VNextSettlementEscrow e;
        bytes32 id;
    }

    struct Case {
        Plan main;
        Plan child;
        bytes32 bond;
    }

    function _ensureVault() internal {
        if (address(vault) == address(0)) vault = new VNextOperatorBondVault(address(factory), address(usdc));
    }

    function _plan(bytes32 job, uint8 tier) internal returns (Plan memory p) {
        return _fromConfig(job, _oneUnitConfig(G, F, BPS, tier));
    }

    function _fromConfig(bytes32 job, VNextSettlementEscrow.UnitConfig[] memory cfg) internal returns (Plan memory p) {
        p.cfg = cfg;
        p.p = _identity(job, 1, p.cfg);
        p.e = VNextSettlementEscrow(factory.createEscrow(p.p));
        p.id = _unitId(p.e);
    }

    function _list(address escrow, bytes32 id) internal pure returns (VNextOperatorBondVault.Covered[] memory c) {
        c = new VNextOperatorBondVault.Covered[](1);
        c[0] = VNextOperatorBondVault.Covered(escrow, id);
    }

    function _empty() internal pure returns (VNextOperatorBondVault.Covered[] memory) {
        return new VNextOperatorBondVault.Covered[](0);
    }

    function _postAt(Plan memory p, uint256 amount, uint64 fundBy, VNextOperatorBondVault.Covered[] memory list)
        internal
        returns (bytes32 id)
    {
        _ensureVault();
        usdc.mint(depositor, amount);
        vm.prank(depositor);
        usdc.approve(address(vault), amount);
        vm.prank(depositor);
        id = vault.post(p.p, p.id, amount, fundBy, list);
    }

    function _post(Plan memory p, uint256 amount, VNextOperatorBondVault.Covered[] memory list)
        internal
        returns (bytes32)
    {
        return _postAt(p, amount, uint64(p.cfg[0].reclaimAt), list);
    }

    function _buyerRelease(Plan memory p) internal {
        VNextSettlementEscrow.BuyerApproval memory approval = _buyerApproval(p.e, p.id);
        approval.jobIdHash = p.p.jobIdHash;
        vm.prank(payer);
        p.e.approveByBuyer(p.id, approval, "");
    }

    function _reclaim(Plan memory p) internal {
        vm.warp(p.cfg[0].reclaimAt);
        p.e.reclaimAfterDeadline(p.id);
    }

    function _refundLead(uint256 amount, bool refusedRefund) internal returns (Case memory c) {
        c.child = _plan(keccak256("covered"), 0);
        _fund(c.child.e, c.child.cfg);
        _buyerRelease(c.child);
        c.main = _plan(JOB, 0);
        c.bond = _post(c.main, amount, _list(address(c.child.e), c.child.id));
        vm.prank(stranger);
        vault.recordCovered(c.bond, 0);
        _fund(c.main.e, c.main.cfg);
        if (refusedRefund) usdc.setTransferMode(MockToken.Mode.REVERT);
        _reclaim(c.main);
        if (address(recipientToken) == address(0)) usdc.setTransferMode(MockToken.Mode.NORMAL);
    }

    function _assertDistribution(bytes32 bond, uint256 payerPaid, uint256 returned, uint256 burned) internal {
        uint256 p0 = usdc.balanceOf(payer);
        uint256 d0 = usdc.balanceOf(depositor);
        uint256 s0 = usdc.balanceOf(SINK);
        uint256 o0 = usdc.balanceOf(operator);
        uint256 r0 = usdc.balanceOf(stranger);
        vm.expectEmit(true, false, false, true, address(vault));
        emit VNextOperatorBondVault.Settled(bond, payerPaid, returned + burned, burned != 0);
        vm.prank(stranger);
        vault.settle(bond);
        assertEq(usdc.balanceOf(payer) - p0, payerPaid, "payer leg");
        assertEq(usdc.balanceOf(depositor) - d0, returned, "depositor leg");
        assertEq(usdc.balanceOf(SINK) - s0, burned, "burn leg");
        assertEq(usdc.balanceOf(operator), o0, "no operator payout");
        assertEq(usdc.balanceOf(stranger), r0, "no relayer payout");
        assertTrue(vault.bondOf(bond).closed);
    }

    function test_V01_exactPullRejectsShortDelivery() public {
        Plan memory p = _plan(JOB, 0);
        _ensureVault();
        usdc.mint(depositor, G);
        usdc.setTransferFromMode(MockToken.Mode.FEE_ON_TRANSFER);
        vm.prank(depositor);
        vm.expectRevert(VNextOperatorBondVault.WrongPullDelta.selector);
        vault.post(p.p, p.id, G, 1, _empty());
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertEq(usdc.balanceOf(depositor), G);
        assertEq(vault.bondOf(vault.bondIdOf(address(p.e), p.id, depositor)).amount, 0);
    }

    function test_V01_duplicateBondReverts() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        vm.prank(depositor);
        vm.expectRevert(VNextOperatorBondVault.BondAlreadyExists.selector);
        vault.post(p.p, p.id, G, 1, _empty());
        assertEq(vault.bondOf(b).amount, G);
    }

    function test_V01_anotherDepositorIsSeparateBond() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 first = _post(p, G, _empty());
        usdc.mint(stranger, G + 1);
        vm.prank(stranger);
        bytes32 second = vault.post(p.p, p.id, G + 1, 1, _empty());
        assertTrue(first != second);
        assertEq(vault.bondOf(first).depositor, depositor);
        assertEq(vault.bondOf(second).depositor, stranger);
        assertEq(usdc.balanceOf(address(vault)), 2 * G + 1);
    }

    function test_V01_sixtyFiveCoveredReverts() public {
        Plan memory p = _plan(JOB, 0);
        _ensureVault();
        assertEq(vault.MAX_COVERED(), 64);
        vm.expectRevert(VNextOperatorBondVault.TooManyCovered.selector);
        vault.post(p.p, p.id, G, 1, new VNextOperatorBondVault.Covered[](65));
    }

    function test_V01_bondShowsPredictedEscrowAndPolicyKey() public {
        Plan memory p = _plan(JOB, 0);
        VNextOperatorBondVault.Covered[] memory list = _list(address(p.e), p.id);
        bytes32 b = _post(p, G, list);
        VNextOperatorBondVault.Bond memory stored = vault.bondOf(b);
        assertEq(stored.escrow, factory.predictEscrow(p.p));
        assertEq(stored.policyKey, VNextSettlementLib.computePolicyKey(payer, operator, JOB));
        assertEq(b, keccak256(abi.encode(address(p.e), p.id, depositor)));
        assertEq(stored.unitId, p.id);
        assertEq(stored.payer, payer);
        assertEq(stored.amount, G);
        assertEq(stored.fundBy, p.cfg[0].reclaimAt);
        assertFalse(stored.closed);
        VNextOperatorBondVault.Covered[] memory saved = vault.coveredOf(b);
        assertEq(saved.length, 1);
        assertEq(saved[0].escrow, address(p.e));
        assertEq(saved[0].unitId, p.id);
        assertFalse(vault.isRecorded(b, 0));
        assertEq(vault.FACTORY(), address(factory));
        assertEq(vault.TOKEN(), address(usdc));
    }

    function test_V01_constructorRejectsAnotherToken() public {
        MockToken other = new MockToken();
        vm.expectRevert(VNextOperatorBondVault.TokenMismatch.selector);
        new VNextOperatorBondVault(address(factory), address(other));
    }

    function test_V01_zeroConstructorArgumentsAndZeroPostRevert() public {
        vm.expectRevert(VNextOperatorBondVault.ZeroFactory.selector);
        new VNextOperatorBondVault(address(0), address(usdc));
        vm.expectRevert(VNextOperatorBondVault.ZeroToken.selector);
        new VNextOperatorBondVault(address(factory), address(0));
        Plan memory p = _plan(JOB, 0);
        _ensureVault();
        vm.expectRevert(VNextOperatorBondVault.ZeroAmount.selector);
        vault.post(p.p, p.id, 0, 1, _empty());
    }

    function test_V01_sixtyFourEntriesAndUndeployedPredictionAreAllowed() public {
        Plan memory p = _plan(JOB, 0);
        p.p.policyNonce = 2;
        address predicted = factory.predictEscrow(p.p);
        assertEq(predicted.code.length, 0);
        bytes32 b = _post(p, G, new VNextOperatorBondVault.Covered[](64));
        assertEq(vault.bondOf(b).escrow, predicted);
        assertEq(vault.coveredOf(b).length, 64);
    }

    function test_V01_balanceReadRequiresExactlyOneWord() public {
        Plan memory p = _plan(JOB, 0);
        _ensureVault();
        vm.mockCall(address(usdc), abi.encodeCall(IERC20.balanceOf, (address(vault))), new bytes(31));
        vm.expectRevert(VNextOperatorBondVault.BalanceReadFailed.selector);
        vault.post(p.p, p.id, G, 1, _empty());
        vm.mockCall(address(usdc), abi.encodeCall(IERC20.balanceOf, (address(vault))), new bytes(64));
        vm.expectRevert(VNextOperatorBondVault.BalanceReadFailed.selector);
        vault.post(p.p, p.id, G, 1, _empty());
    }

    function test_V02_withdrawBeforeFundByReverts() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        vm.warp(p.cfg[0].reclaimAt - 1);
        vm.expectRevert(VNextOperatorBondVault.FundingWindowOpen.selector);
        vault.withdrawUnfunded(b);
        assertFalse(vault.bondOf(b).closed);
    }

    function test_V02_unfundedAtFundByReturnsEverythingToDepositor() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        uint256 p0 = usdc.balanceOf(payer);
        vm.warp(p.cfg[0].reclaimAt);
        vm.prank(stranger);
        vault.withdrawUnfunded(b);
        assertEq(usdc.balanceOf(depositor), G);
        assertEq(usdc.balanceOf(stranger), 0);
        assertEq(usdc.balanceOf(payer), p0);
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertTrue(vault.bondOf(b).closed);
    }

    function test_V02_fundedUnitRefusesWithdrawalForever() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        _fund(p.e, p.cfg);
        vm.warp(p.cfg[0].reclaimAt);
        vm.expectRevert(VNextOperatorBondVault.BackedUnitFunded.selector);
        vault.withdrawUnfunded(b);
        vm.warp(block.timestamp + 365 days);
        vm.expectRevert(VNextOperatorBondVault.BackedUnitFunded.selector);
        vault.withdrawUnfunded(b);
    }

    function test_V02_anotherFundedGenerationAllowsWithdrawal() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        PolicyIdentity memory newer = p.p;
        newer.policyNonce = 2;
        VNextSettlementEscrow e = VNextSettlementEscrow(factory.createEscrow(newer));
        _fund(e, p.cfg);
        vm.warp(p.cfg[0].reclaimAt);
        vault.withdrawUnfunded(b);
        assertEq(usdc.balanceOf(depositor), G);
        assertTrue(vault.bondOf(b).closed);
    }

    function test_V02_uncreatedGenerationWithdrawsWhenAnotherGenerationIsFunded() public {
        Plan memory p;
        p.cfg = _oneUnitConfig(G, F, BPS, 0);
        p.p = _identity(JOB, 1, p.cfg);
        address predicted = factory.predictEscrow(p.p);
        p.e = VNextSettlementEscrow(predicted);
        p.id = VNextSettlementLib.computeSettlementUnitId(
            block.chainid, predicted, JOB, p.cfg[0].milestoneIndex, p.cfg[0].stepId
        );
        assertEq(predicted.code.length, 0);
        bytes32 b = _post(p, G, _empty());
        assertEq(predicted.code.length, 0);

        PolicyIdentity memory newer = _identity(JOB, 2, p.cfg);
        VNextSettlementEscrow e = VNextSettlementEscrow(factory.createEscrow(newer));
        _fund(e, p.cfg);
        assertTrue(address(e) != predicted);
        assertEq(factory.fundedEscrowOf(vault.bondOf(b).policyKey), address(e));
        assertEq(predicted.code.length, 0);

        vm.warp(vault.bondOf(b).fundBy);
        vm.expectCall(predicted, bytes(""), uint64(0));
        vm.prank(stranger);
        vault.withdrawUnfunded(b);
        assertEq(usdc.balanceOf(depositor), G);
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertTrue(vault.bondOf(b).closed);
        assertEq(predicted.code.length, 0);
    }

    function test_V03_reclaimAtFundingRaceRejectsFundAndAllowsWithdrawal() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        VNextSettlementEscrow.PolicyAcceptance memory a = _acceptance(p.e, p.cfg);
        vm.warp(p.cfg[0].reclaimAt);
        vm.prank(payer);
        vm.expectRevert(VNextSettlementEscrow.BadReclaim.selector);
        p.e.fund(p.cfg, a);
        vault.withdrawUnfunded(b);
        assertEq(usdc.balanceOf(depositor), G);
    }

    function _releaseLead(bool allocated) internal {
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        _buyerRelease(child);
        Plan memory main = _plan(JOB, 0);
        bytes32 b = _post(main, 2 * G, _list(address(child.e), child.id));
        vault.recordCovered(b, 0);
        _fund(main.e, main.cfg);
        if (allocated) usdc.setTransferMode(MockToken.Mode.REVERT);
        _buyerRelease(main);
        usdc.setTransferMode(MockToken.Mode.NORMAL);
        assertEq(uint256(main.e.unitState(main.id)), allocated ? 6 : 8);
        // Even an unreadable finding source is irrelevant on the release branch.
        vm.mockCallRevert(address(attester), abi.encodeCall(IOracleAttester.disabledAt, ()), bytes("unreadable"));
        _assertDistribution(b, 0, 2 * G, 0);
        assertEq(vault.paidOf(address(child.e), child.id), 0);
    }

    function test_V04_releaseAllocatedReturnsWholeLeadDespiteLoss() public {
        _releaseLead(true);
    }

    function test_V04_settledReleasedReturnsWholeLeadDespiteLoss() public {
        _releaseLead(false);
    }

    function test_V04_releaseSkipsZeroPayerTransferAndEmitsNoOwed() public {
        _useRecipientToken();
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, 2 * G, _empty());
        _fund(p.e, p.cfg);
        _buyerRelease(p);
        recipientToken.resetLog();

        vm.expectCall(address(usdc), abi.encodeCall(IERC20.transfer, (payer, 0)), uint64(0));
        vm.recordLogs();
        _assertDistribution(b, 0, 2 * G, 0);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(vault) && logs[i].topics.length != 0) {
                assertTrue(logs[i].topics[0] != keccak256("Owed(address,uint256)"), "no Owed event");
            }
        }
        assertEq(recipientToken.logLength(), 1);
        assertEq(recipientToken.recipients(0), depositor);
        assertEq(recipientToken.amounts(0), 2 * G);
        assertEq(vault.owedOf(payer), 0);
        assertEq(vault.owedOf(depositor), 0);
    }

    function test_V05_lossBelowBondPaysGrossAndReturnsRest() public {
        Case memory c = _refundLead(2 * G, false);
        (uint256 g, uint256 f, uint256 n) = c.child.e.feeAmountsOf(c.child.id);
        assertTrue(f > 0 && f < g && f != n && g != n);
        _assertDistribution(c.bond, G, G, 0);
        assertEq(vault.paidOf(address(c.child.e), c.child.id), G);
    }

    function test_V05_lossAboveBondCapsPayerPayment() public {
        Case memory c = _refundLead(G / 3, false);
        _assertDistribution(c.bond, G / 3, 0, 0);
        assertEq(vault.paidOf(address(c.child.e), c.child.id), G / 3);
    }

    function test_V05_zeroLossReturnsWholeBond() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, 2 * G, _empty());
        _fund(p.e, p.cfg);
        _reclaim(p);
        _assertDistribution(b, 0, 2 * G, 0);
    }

    function test_V05_refundAllocatedCountsAsFailureWithPositiveLoss() public {
        Case memory c = _refundLead(2 * G, true);
        assertEq(uint256(c.main.e.unitState(c.main.id)), 7);
        _assertDistribution(c.bond, G, G, 0);
    }

    function test_V05_refundedCoveredUnitAddsNoLoss() public {
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        Plan memory main = _plan(JOB, 0);
        bytes32 b = _post(main, 2 * G, _list(address(child.e), child.id));
        vault.recordCovered(b, 0);
        _fund(main.e, main.cfg);
        _reclaim(child);
        _reclaim(main);
        assertEq(uint256(child.e.unitState(child.id)), 9);
        _assertDistribution(b, 0, 2 * G, 0);
        assertEq(vault.paidOf(address(child.e), child.id), 0);
    }

    function test_V05_releaseAllocatedCoveredUnitCountsFullGross() public {
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        usdc.setTransferMode(MockToken.Mode.REVERT);
        _buyerRelease(child);
        usdc.setTransferMode(MockToken.Mode.NORMAL);
        assertEq(uint256(child.e.unitState(child.id)), 6);
        Plan memory main = _plan(JOB, 0);
        bytes32 b = _post(main, 2 * G, _list(address(child.e), child.id));
        vault.recordCovered(b, 0);
        _fund(main.e, main.cfg);
        _reclaim(main);
        _assertDistribution(b, G, G, 0);
    }

    function test_V05_refundAllocatedCoveredUnitAddsNoLoss() public {
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        Plan memory main = _plan(JOB, 0);
        bytes32 b = _post(main, 2 * G, _list(address(child.e), child.id));
        vault.recordCovered(b, 0);
        _fund(main.e, main.cfg);
        usdc.setTransferMode(MockToken.Mode.REVERT);
        _reclaim(child);
        usdc.setTransferMode(MockToken.Mode.NORMAL);
        assertEq(uint256(child.e.unitState(child.id)), 7);
        _reclaim(main);
        _assertDistribution(b, 0, 2 * G, 0);
        assertEq(vault.paidOf(address(child.e), child.id), 0);
    }

    function _useRecipientToken() internal {
        recipientToken = new BondRecipientToken();
        // The inherited fixture talks to the common mint/transfer/approve ABI.
        usdc = MockToken(address(recipientToken));
        usdc.mint(payer, 1_000_000e6);
        factory = new VNextSettlementEscrowFactory(
            address(usdc), address(attester), address(escalation), O5_SCHEMA, bytes32(0)
        );
    }

    function _useRealCohorts() internal {
        realPrimary = new Fixed2of3O5Attester(
            vm.addr(sk1), vm.addr(sk2), vm.addr(sk3), DEAD_EAS, O5_SCHEMA, REAL_COHORT, makeAddr("primary revoker")
        );
        realEscalation = new Fixed2of3O5Attester(
            vm.addr(esk1),
            vm.addr(esk2),
            vm.addr(esk3),
            DEAD_EAS,
            O5_SCHEMA,
            ESC_REAL_COHORT,
            makeAddr("escalation revoker")
        );
        factory = new VNextSettlementEscrowFactory(
            address(usdc), address(realPrimary), address(realEscalation), O5_SCHEMA, realPrimary.o5TypeHash()
        );
    }

    function _escalationSigs(bytes32 digest) internal pure returns (bytes[] memory sigs) {
        sigs = new bytes[](2);
        (uint256 lo, uint256 hi) = vm.addr(esk1) < vm.addr(esk2) ? (esk1, esk2) : (esk2, esk1);
        sigs[0] = _sign(lo, digest);
        sigs[1] = _sign(hi, digest);
    }

    function _realAccept(Plan memory p) internal {
        _commit(p.e, p.id, PKG);
        O5Verdict memory v = _o5FullVerdict(p.e, p.id, 1, 1);
        v.jobIdHash = p.p.jobIdHash;
        v.oracleAuthEpoch = REAL_COHORT;
        realPrimary.attestO5(v, address(p.e), _ascendingSigs(realPrimary.digestOf(v)));
        p.e.acceptAssertion(p.id);
    }

    function _realAdjudicate(Plan memory p, uint8 role, uint8 outcome)
        internal
        returns (O5AdjudicationRecord memory r)
    {
        (,, bytes32 accepted,,,,) = p.e.settlement(p.id);
        uint64 anchor = uint64(role == O5_ADJ_ROLE_APPEAL ? p.e.challengedAtOf(p.id) : p.e.emergencyAnchorOf(p.id));
        O5Adjudication memory a = O5Adjudication({
            settlementUnitId: p.id,
            escrow: address(p.e),
            reviewedAssertionId: accepted,
            role: role,
            outcome: outcome,
            oracleAuthEpoch: ESC_REAL_COHORT,
            windowAnchor: anchor
        });
        realEscalation.adjudicate(a, _escalationSigs(realEscalation.adjudicationDigestOf(a)));
        r = realEscalation.adjudicationOf(p.id, role, address(p.e), anchor);
        assertTrue(r.adjudicationId != bytes32(0));
        assertEq(r.decidedAt, block.timestamp);
    }

    function _realLead(bool challenged) internal returns (Case memory c) {
        _useRecipientToken();
        _useRealCohorts();
        c.child = _plan(keccak256("covered"), 0);
        _fund(c.child.e, c.child.cfg);
        _buyerRelease(c.child);
        c.main = _plan(JOB, 1);
        c.bond = _post(c.main, 2 * G, _list(address(c.child.e), c.child.id));
        vault.recordCovered(c.bond, 0);
        _fund(c.main.e, c.main.cfg);
        _realAccept(c.main);
        if (challenged) {
            vm.warp(block.timestamp + 11);
            _challenge(c.main.e, c.main.id);
        }
    }

    function _disableReal() internal returns (uint64 d) {
        vm.prank(realPrimary.revoker());
        realPrimary.disable();
        d = realPrimary.disabledAt();
    }

    function _assertOrderedBurn(Case memory c) internal {
        recipientToken.resetLog();
        _assertDistribution(c.bond, G, 0, G);
        assertEq(recipientToken.logLength(), 2);
        assertEq(recipientToken.recipients(0), payer);
        assertEq(recipientToken.amounts(0), G);
        assertEq(recipientToken.recipients(1), SINK);
        assertEq(recipientToken.amounts(1), G);
        assertEq(vault.paidOf(address(c.child.e), c.child.id), G);
    }

    function test_V06_realAppealOverturnPaysPayerFirstThenBurnsRest() public {
        Case memory c = _realLead(true);
        _realAdjudicate(c.main, O5_ADJ_ROLE_APPEAL, O5_ADJ_OVERTURN);
        c.main.e.resolveEscalation(c.main.id, O5_ADJ_ROLE_APPEAL);
        assertEq(uint256(c.main.e.unitState(c.main.id)), 9);
        _assertOrderedBurn(c);
    }

    function test_V06_realAppealBeforeDisableInsideAppealWindowBurnsRest() public {
        Case memory c = _realLead(true);
        uint256 challengedAt = c.main.e.challengedAtOf(c.main.id);
        vm.warp(challengedAt + 1);
        O5AdjudicationRecord memory r = _realAdjudicate(c.main, O5_ADJ_ROLE_APPEAL, O5_ADJ_OVERTURN);
        assertGe(r.decidedAt, challengedAt);
        vm.warp(uint256(r.decidedAt) + 1);
        uint64 d = _disableReal();
        assertLt(r.decidedAt, d);
        assertLt(d, challengedAt + AW);
        assertEq(c.main.e.emergencyAnchorOf(c.main.id), d);

        c.main.e.resolveEscalation(c.main.id, O5_ADJ_ROLE_APPEAL);
        assertEq(uint256(c.main.e.unitState(c.main.id)), uint256(UnitState.SETTLED_REFUNDED));
        _assertOrderedBurn(c);
    }

    function test_V07_realEmergencyOverturnPaysPayerFirstThenBurnsRest() public {
        Case memory c = _realLead(false);
        vm.warp(block.timestamp + 10);
        uint64 d = _disableReal();
        assertEq(c.main.e.emergencyAnchorOf(c.main.id), d);
        _realAdjudicate(c.main, O5_ADJ_ROLE_EMERGENCY, O5_ADJ_OVERTURN);
        c.main.e.resolveEscalation(c.main.id, O5_ADJ_ROLE_EMERGENCY);
        assertEq(uint256(c.main.e.unitState(c.main.id)), 9);
        _assertOrderedBurn(c);
    }

    function test_V07_realEmergencyOnChallengedUnitInsideAppealWindowBurnsRest() public {
        Case memory c = _realLead(true);
        uint64 challengedAt = uint64(c.main.e.challengedAtOf(c.main.id));
        assertEq(uint256(c.main.e.unitState(c.main.id)), uint256(UnitState.CHALLENGED));
        vm.warp(uint256(challengedAt) + 1);
        uint64 d = _disableReal();
        assertGt(d, challengedAt);
        assertLt(d, uint256(challengedAt) + AW);
        assertLe(uint256(d) + EW, c.main.cfg[0].reclaimAt);
        assertEq(c.main.e.emergencyAnchorOf(c.main.id), d);
        O5AdjudicationRecord memory appeal =
            realEscalation.adjudicationOf(c.main.id, O5_ADJ_ROLE_APPEAL, address(c.main.e), challengedAt);
        assertEq(appeal.adjudicationId, bytes32(0), "no earlier appeal");

        vm.warp(uint256(d) + 1);
        O5AdjudicationRecord memory r = _realAdjudicate(c.main, O5_ADJ_ROLE_EMERGENCY, O5_ADJ_OVERTURN);
        assertGe(r.decidedAt, d);
        assertLt(r.decidedAt, uint256(d) + EW);
        c.main.e.resolveEscalation(c.main.id, O5_ADJ_ROLE_EMERGENCY);
        assertEq(uint256(c.main.e.unitState(c.main.id)), uint256(UnitState.SETTLED_REFUNDED));
        _assertOrderedBurn(c);
    }

    /// @dev The mock permits replacing a consume-once adjudication after refund. A real cohort cannot
    ///      replace it or stamp a backdated/ill-bound record; these fixtures isolate each defensive read.
    function _mockRefundRecord(uint8 role)
        internal
        returns (Case memory c, O5AdjudicationRecord memory r, uint64 anchor)
    {
        c.child = _plan(keccak256("covered"), 0);
        _fund(c.child.e, c.child.cfg);
        _buyerRelease(c.child);
        c.main = _plan(JOB, 1);
        c.bond = _post(c.main, 2 * G, _list(address(c.child.e), c.child.id));
        vault.recordCovered(c.bond, 0);
        _fund(c.main.e, c.main.cfg);
        _acceptNow(c.main.e, c.main.id);
        if (role == O5_ADJ_ROLE_APPEAL) {
            vm.warp(block.timestamp + 11);
            _challenge(c.main.e, c.main.id);
            anchor = uint64(c.main.e.challengedAtOf(c.main.id));
        } else {
            vm.warp(block.timestamp + 10);
            attester.disableAtNow();
            anchor = attester.disabledAt();
        }
        _adjudicate(c.main.e, c.main.id, role, O5_ADJ_OVERTURN);
        r = escalation.adjudicationOf(c.main.id, role, address(c.main.e), anchor);
        c.main.e.resolveEscalation(c.main.id, role);
        assertEq(uint256(c.main.e.unitState(c.main.id)), 9);
    }

    function _replaceRecord(Case memory c, uint8 role, uint64 anchor, O5AdjudicationRecord memory r) internal {
        escalation.setAdjudication(c.main.id, role, address(c.main.e), anchor, r);
    }

    function _notFinding(uint8 role, uint8 defect) internal {
        (Case memory c, O5AdjudicationRecord memory r, uint64 anchor) = _mockRefundRecord(role);
        if (defect == 0) r.outcome = O5_ADJ_UPHOLD;
        if (defect == 1) r.reviewedAssertionId = keccak256("another assertion");
        if (defect == 2) r.decidedAt = anchor - 1;
        if (defect == 3) r.escrow = makeAddr("another escrow");
        if (defect == 4) r.role = role == O5_ADJ_ROLE_APPEAL ? O5_ADJ_ROLE_EMERGENCY : O5_ADJ_ROLE_APPEAL;
        if (defect == 5) r.decidedAt = uint64(uint256(anchor) + (role == O5_ADJ_ROLE_APPEAL ? AW : EW));
        if (defect == 6) r.decidedAt = uint64(uint256(anchor) + (role == O5_ADJ_ROLE_APPEAL ? AW : EW) + 1);
        if (defect == 7) r.adjudicationId = bytes32(0);
        _replaceRecord(c, role, anchor, r);
        _assertDistribution(c.bond, G, G, 0);
    }

    // Each mock cell replaces a terminal consume-once record, an edge the real attester cannot write.
    function test_V08_upholdIsNotFinding() public {
        // Mock edge: a real cohort cannot replace the terminal OVERTURN with this UPHOLD.
        _notFinding(O5_ADJ_ROLE_APPEAL, 0);
    }

    function test_V08_anotherAssertionIsNotFinding() public {
        // Mock edge: real adjudicate rejects a review of anything but the accepted assertion.
        _notFinding(O5_ADJ_ROLE_APPEAL, 1);
    }

    // Real adjudicate stamps now and requires the anchor already open, so it cannot decide before it.
    function test_V08_appealBeforeAnchorIsNotFinding() public {
        // Mock edge: the real attester cannot stamp a decision before the challenge anchor.
        _notFinding(O5_ADJ_ROLE_APPEAL, 2);
    }

    function test_V08_emergencyBeforeAnchorIsNotFinding() public {
        // Mock edge: the real attester cannot stamp a decision before the disable anchor.
        _notFinding(O5_ADJ_ROLE_EMERGENCY, 2);
    }

    // Real adjudicate binds both escrow and role to its slot; the mock exposes the malformed-slot edge.
    function test_V08_anotherEscrowIsNotFinding() public {
        // Mock edge: real adjudicate keys a record under its own escrow, never this malformed slot.
        _notFinding(O5_ADJ_ROLE_APPEAL, 3);
    }

    function test_V08_wrongRoleInLookedUpSlotIsNotFinding() public {
        // Mock edge: a real record's slot role always matches the role stored in that record.
        _notFinding(O5_ADJ_ROLE_APPEAL, 4);
    }

    // A replaced terminal record lets the vault's nominal upper bound be tested with d == 0.
    function test_V08_appealAtWindowEndIsNotFinding() public {
        // Mock edge: replace a terminal refund record to isolate the nominal appeal bound with d == 0.
        _notFinding(O5_ADJ_ROLE_APPEAL, 5);
    }

    function test_V08_appealAfterWindowEndIsNotFinding() public {
        // Mock edge: a real cohort cannot overwrite the refund's consume-once record with a later one.
        _notFinding(O5_ADJ_ROLE_APPEAL, 6);
    }

    function test_V08_emergencyAtWindowEndIsNotFinding() public {
        // Mock edge: replace the already-applied terminal record; the real late-write route is tested below.
        _notFinding(O5_ADJ_ROLE_EMERGENCY, 5);
    }

    function test_V08_emergencyAfterWindowEndIsNotFinding() public {
        // Mock edge: replace the already-applied terminal record; real consume-once storage forbids this.
        _notFinding(O5_ADJ_ROLE_EMERGENCY, 6);
    }

    function test_V08_zeroAdjudicationIdIsNotFinding() public {
        // Mock edge: real adjudicate never writes a record carrying a zero adjudication id.
        _notFinding(O5_ADJ_ROLE_APPEAL, 7);
    }

    function _lateRealEmergency(uint256 offset) internal {
        Case memory c = _realLead(false);
        vm.warp(block.timestamp + 10);
        uint64 d = _disableReal();
        vm.warp(uint256(d) + EW + offset);
        _realAdjudicate(c.main, O5_ADJ_ROLE_EMERGENCY, O5_ADJ_OVERTURN);
        vm.expectRevert(VNextSettlementEscrow.WindowStillOpen.selector);
        c.main.e.resolveEscalation(c.main.id, O5_ADJ_ROLE_EMERGENCY);
        c.main.e.finalize(c.main.id);
        assertEq(uint256(c.main.e.unitState(c.main.id)), 9);
        _assertDistribution(c.bond, G, G, 0);
    }

    function test_V08_realEmergencyAtWindowEndIsNotFinding() public {
        _lateRealEmergency(0);
    }

    function test_V08_realEmergencyAfterWindowEndIsNotFinding() public {
        _lateRealEmergency(1);
    }

    function _lateRealAppeal(uint256 offset) internal {
        Case memory c = _realLead(true);
        (,,,,, uint64 anchor,) = c.main.e.settlement(c.main.id);
        vm.warp(uint256(anchor) + 20);
        uint64 d = _disableReal();
        assertLt(d, uint256(anchor) + AW);
        vm.warp(uint256(d) + offset);
        O5AdjudicationRecord memory r = _realAdjudicate(c.main, O5_ADJ_ROLE_APPEAL, O5_ADJ_OVERTURN);
        assertGe(r.decidedAt, d);
        assertEq(uint256(c.main.e.unitState(c.main.id)), 3);
        vm.expectRevert(VNextSettlementEscrow.WindowStillOpen.selector);
        c.main.e.resolveEscalation(c.main.id, O5_ADJ_ROLE_APPEAL);
        vm.warp(uint256(d) + EW);
        c.main.e.finalize(c.main.id);
        assertEq(uint256(c.main.e.unitState(c.main.id)), 9);
        _assertDistribution(c.bond, G, G, 0);
    }

    function test_V08_realAppealAtDisableReturnsRestAfterEmergencySilence() public {
        _lateRealAppeal(0);
    }

    function test_V08_realAppealAfterDisableReturnsRestAfterEmergencySilence() public {
        _lateRealAppeal(1);
    }

    function test_V08_zeroAcceptedAssertionIsNotFinding() public {
        // The base also rejects ZeroReviewedAssertion in real adjudicate; inject this impossible record.
        Case memory c;
        c.child = _plan(keccak256("covered"), 0);
        _fund(c.child.e, c.child.cfg);
        _buyerRelease(c.child);
        c.main = _plan(JOB, 1);
        c.bond = _post(c.main, 2 * G, _list(address(c.child.e), c.child.id));
        vault.recordCovered(c.bond, 0);
        _fund(c.main.e, c.main.cfg);
        attester.disableAtNow();
        uint64 d = attester.disabledAt();
        vm.warp(uint256(d) + EW);
        c.main.e.finalize(c.main.id);
        (,, bytes32 accepted,,,,) = c.main.e.settlement(c.main.id);
        assertEq(accepted, bytes32(0));
        _replaceRecord(
            c,
            O5_ADJ_ROLE_EMERGENCY,
            d,
            O5AdjudicationRecord({
                adjudicationId: keccak256("zero-claim review"),
                reviewedAssertionId: bytes32(0),
                escrow: address(c.main.e),
                decidedAt: d,
                role: O5_ADJ_ROLE_EMERGENCY,
                outcome: O5_ADJ_OVERTURN
            })
        );
        _assertDistribution(c.bond, G, G, 0);
    }

    function test_V09_backupTimeoutIsFailureWithoutFinding() public {
        Case memory c = _realLead(false);
        // Use a fresh, never-asserted main while retaining the same real cohorts and funded coverage.
        Plan memory p = _plan(keccak256("backup timeout main"), 1);
        bytes32 b = _post(p, 2 * G, _list(address(c.child.e), c.child.id));
        vault.recordCovered(b, 0);
        _fund(p.e, p.cfg);
        vm.warp(p.cfg[0].reclaimAt - CW - AW - BW);
        vm.prank(operator);
        p.e.invokeBackup(p.id);
        vm.warp(p.cfg[0].reclaimAt - CW - AW);
        p.e.finalize(p.id);
        assertEq(uint256(p.e.unitState(p.id)), 9);
        _assertDistribution(b, G, G, 0);
    }

    function test_V09_realEmergencySilenceIsFailureWithoutFinding() public {
        Case memory c = _realLead(false);
        vm.warp(block.timestamp + 10);
        uint64 d = _disableReal();
        vm.warp(uint256(d) + EW);
        c.main.e.finalize(c.main.id);
        assertEq(uint256(c.main.e.unitState(c.main.id)), 9);
        _assertDistribution(c.bond, G, G, 0);
    }

    function test_V10_laterFundedCoveredEscrowCannotBeRecordedOrCounted() public {
        Plan memory main = _plan(JOB, 0);
        VNextSettlementEscrow.UnitConfig[] memory cfg = _oneUnitConfig(G, F, BPS, 0);
        cfg[0].reclaimAt += 30 days;
        Plan memory child = _fromConfig(keccak256("later covered"), cfg);
        bytes32 b = _post(main, 2 * G, _list(address(child.e), child.id));
        _fund(main.e, main.cfg);
        _reclaim(main);
        _fund(child.e, child.cfg);
        _buyerRelease(child);
        vm.expectRevert(VNextOperatorBondVault.MainAlreadyFunded.selector);
        vault.recordCovered(b, 0);
        assertFalse(vault.isRecorded(b, 0));
        _assertDistribution(b, 0, 2 * G, 0);
        assertEq(vault.paidOf(address(child.e), child.id), 0);
    }

    function test_V10_anotherFundedGenerationAlsoPreventsRecordingAndSettlement() public {
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        Plan memory main = _plan(JOB, 0);
        bytes32 b = _post(main, G, _list(address(child.e), child.id));
        PolicyIdentity memory other = main.p;
        other.policyNonce = 2;
        VNextSettlementEscrow funded = VNextSettlementEscrow(factory.createEscrow(other));
        _fund(funded, main.cfg);
        vm.expectRevert(VNextOperatorBondVault.MainAlreadyFunded.selector);
        vault.recordCovered(b, 0);
        vm.expectRevert(VNextOperatorBondVault.MainNotFunded.selector);
        vault.settle(b);
        assertFalse(vault.isRecorded(b, 0));
    }

    function test_V11_otherEscrowRecordedBeforeMainFundingCounts() public {
        Case memory c = _refundLead(2 * G, false);
        assertTrue(vault.isRecorded(c.bond, 0));
        _assertDistribution(c.bond, G, G, 0);
    }

    function _twoUnitPlan() internal returns (Plan memory p, bytes32 childId) {
        VNextSettlementEscrow.UnitConfig[] memory single = _oneUnitConfig(G, F, BPS, 0);
        VNextSettlementEscrow.UnitConfig[] memory cfg = new VNextSettlementEscrow.UnitConfig[](2);
        cfg[0] = single[0];
        // Copy via a second allocation so modifying the second step cannot alias the first.
        cfg[1] = _oneUnitConfig(G, F, BPS, 0)[0];
        cfg[1].milestoneIndex = 1;
        cfg[1].stepId = keccak256("second step");
        p = _fromConfig(JOB, cfg);
        childId =
            VNextSettlementLib.computeSettlementUnitId(block.chainid, address(p.e), JOB, 1, keccak256("second step"));
    }

    function _buyerReleaseId(VNextSettlementEscrow e, bytes32 id) internal {
        VNextSettlementEscrow.BuyerApproval memory a = _buyerApproval(e, id);
        a.jobIdHash = e.jobIdHash();
        vm.prank(payer);
        e.approveByBuyer(id, a, "");
    }

    function test_V11_mainEscrowUnitCountsWithoutRecording() public {
        (Plan memory p, bytes32 childId) = _twoUnitPlan();
        bytes32 b = _post(p, 2 * G, _list(address(p.e), childId));
        _fund(p.e, p.cfg);
        _buyerReleaseId(p.e, childId);
        _reclaim(p);
        assertFalse(vault.isRecorded(b, 0));
        _assertDistribution(b, G, G, 0);
        assertEq(vault.paidOf(address(p.e), childId), G);
    }

    function test_V12_lookalikeIdentityCannotBeRecorded() public {
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        BondLookalike fake = new BondLookalike(payer, operator, child.p.jobIdHash);
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _list(address(fake), child.id));
        vm.expectRevert(VNextOperatorBondVault.CoveredNotFactoryFunded.selector);
        vault.recordCovered(b, 0);
        assertFalse(vault.isRecorded(b, 0));
    }

    function test_V12_otherPayerCannotBeRecorded() public {
        uint256 oldPk = payerPk;
        address oldPayer = payer;
        payerPk = uint256(keccak256("bond other payer"));
        payer = vm.addr(payerPk);
        usdc.mint(payer, G);
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        payerPk = oldPk;
        payer = oldPayer;
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _list(address(child.e), child.id));
        vm.expectRevert(VNextOperatorBondVault.CoveredPayerMismatch.selector);
        vault.recordCovered(b, 0);
        assertFalse(vault.isRecorded(b, 0));
    }

    function test_V12_missingUnitCannotBeRecorded() public {
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _list(address(child.e), keccak256("missing")));
        vm.expectRevert(VNextOperatorBondVault.CoveredUnitMissing.selector);
        vault.recordCovered(b, 0);
        assertFalse(vault.isRecorded(b, 0));
    }

    function test_V12_recordRequiresOpenBondValidIndexAndFreshFlag() public {
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _list(address(child.e), child.id));
        vm.expectRevert(VNextOperatorBondVault.IndexOutOfBounds.selector);
        vault.recordCovered(b, 1);
        vm.prank(stranger);
        vault.recordCovered(b, 0);
        vm.expectRevert(VNextOperatorBondVault.AlreadyRecorded.selector);
        vault.recordCovered(b, 0);
        vm.warp(p.cfg[0].reclaimAt);
        vault.withdrawUnfunded(b);
        vm.expectRevert(VNextOperatorBondVault.BondClosed.selector);
        vault.recordCovered(b, 0);
        vm.expectRevert(VNextOperatorBondVault.BondNotFound.selector);
        vault.recordCovered(keccak256("absent bond"), 0);
    }

    function test_V13_unfundedMainCannotSettle() public {
        Plan memory p = _plan(JOB, 1);
        bytes32 b = _post(p, G, _empty());
        vm.expectRevert(VNextOperatorBondVault.MainNotFunded.selector);
        vault.settle(b);
        assertFalse(vault.bondOf(b).closed);
    }

    function _liveMain(uint8 state) internal {
        Plan memory p = _plan(JOB, 1);
        bytes32 b = _post(p, G, _empty());
        _fund(p.e, p.cfg);
        if (state == 2 || state == 3) _acceptNow(p.e, p.id);
        if (state == 3) _challenge(p.e, p.id);
        if (state == 4 || state == 5) {
            _commit(p.e, p.id, PKG);
            vm.warp(p.cfg[0].reclaimAt - CW - AW - BW);
            vm.prank(operator);
            p.e.invokeBackup(p.id);
            if (state == 5) {
                O5Verdict memory v = _o5FullVerdict(p.e, p.id, 1, 1);
                v.oracleAuthEpoch = ESC_COHORT;
                escalation.setAssertion(p.id, _assertionFor(v, address(p.e)));
                p.e.acceptAssertion(p.id);
            }
        }
        assertEq(uint256(p.e.unitState(p.id)), state);
        vm.expectRevert(VNextOperatorBondVault.MainStillLive.selector);
        vault.settle(b);
        assertFalse(vault.bondOf(b).closed);
        assertEq(usdc.balanceOf(address(vault)), G);
    }

    function test_V13_fundedActiveMainWaits() public {
        _liveMain(1);
    }

    function test_V13_primaryAssertedMainWaits() public {
        _liveMain(2);
    }

    function test_V13_challengedMainWaits() public {
        _liveMain(3);
    }

    function test_V13_backupPendingMainWaits() public {
        _liveMain(4);
    }

    function test_V13_backupAssertedMainWaits() public {
        _liveMain(5);
    }

    function test_V13_countedCoveredLiveWaitsEvenAfterCapThenSettles() public {
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        Plan memory live = _plan(keccak256("live covered"), 0);
        _fund(live.e, live.cfg);
        _buyerRelease(child);
        Plan memory p = _plan(JOB, 0);
        VNextOperatorBondVault.Covered[] memory list = new VNextOperatorBondVault.Covered[](2);
        list[0] = VNextOperatorBondVault.Covered(address(child.e), child.id);
        list[1] = VNextOperatorBondVault.Covered(address(live.e), live.id);
        bytes32 b = _post(p, G / 2, list);
        vault.recordCovered(b, 0);
        vault.recordCovered(b, 1);
        _fund(p.e, p.cfg);
        _reclaim(p);
        vm.expectRevert(VNextOperatorBondVault.CoveredStillLive.selector);
        vault.settle(b);
        assertEq(vault.paidOf(address(child.e), child.id), 0, "failed settle rolls ledger back");
        assertFalse(vault.bondOf(b).closed);
        live.e.reclaimAfterDeadline(live.id);
        _assertDistribution(b, G / 2, 0, 0);
    }

    function _coveredLive(uint8 state) internal {
        Plan memory child = _plan(keccak256("covered"), 1);
        _fund(child.e, child.cfg);
        Plan memory main = _plan(JOB, 0);
        bytes32 b = _post(main, 2 * G, _list(address(child.e), child.id));
        vault.recordCovered(b, 0);
        _fund(main.e, main.cfg);
        if (state == 2 || state == 3) _acceptNow(child.e, child.id);
        if (state == 3) _challenge(child.e, child.id);
        if (state == 4 || state == 5) {
            _commit(child.e, child.id, PKG);
            vm.warp(child.cfg[0].reclaimAt - CW - AW - BW);
            vm.prank(operator);
            child.e.invokeBackup(child.id);
            if (state == 5) {
                O5Verdict memory v = _o5FullVerdict(child.e, child.id, 1, 1);
                v.oracleAuthEpoch = ESC_COHORT;
                escalation.setAssertion(child.id, _assertionFor(v, address(child.e)));
                child.e.acceptAssertion(child.id);
            }
        }
        _reclaim(main);
        assertEq(uint256(child.e.unitState(child.id)), state);
        vm.expectRevert(VNextOperatorBondVault.CoveredStillLive.selector);
        vault.settle(b);
        assertFalse(vault.bondOf(b).closed);
        child.e.finalize(child.id);
        uint256 loss = state == 4 ? 0 : G;
        _assertDistribution(b, loss, 2 * G - loss, 0);
    }

    function test_V13_primaryAssertedCoveredWaits() public {
        _coveredLive(2);
    }

    function test_V13_challengedCoveredWaits() public {
        _coveredLive(3);
    }

    function test_V13_backupPendingCoveredWaits() public {
        _coveredLive(4);
    }

    function test_V13_backupAssertedCoveredWaits() public {
        _coveredLive(5);
    }

    function test_V14_sharedGrossCapAcrossMainsPartialAndDuplicateEntries() public {
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        _buyerRelease(child);
        Plan memory p1 = _plan(JOB, 0);
        Plan memory p2 = _plan(keccak256("second main"), 0);
        bytes32 b1 = _post(p1, G / 3, _list(address(child.e), child.id));
        VNextOperatorBondVault.Covered[] memory duplicates = new VNextOperatorBondVault.Covered[](2);
        duplicates[0] = VNextOperatorBondVault.Covered(address(child.e), child.id);
        duplicates[1] = duplicates[0];
        bytes32 b2 = _post(p2, 2 * G, duplicates);
        vault.recordCovered(b1, 0);
        vault.recordCovered(b2, 0);
        vault.recordCovered(b2, 1);
        _fund(p1.e, p1.cfg);
        _fund(p2.e, p2.cfg);
        _reclaim(p1);
        _reclaim(p2);
        _assertDistribution(b1, G / 3, 0, 0);
        assertEq(vault.paidOf(address(child.e), child.id), G / 3);
        _assertDistribution(b2, G - G / 3, G + G / 3, 0);
        assertEq(vault.paidOf(address(child.e), child.id), G);
        assertEq(vault.paidOf(address(p1.e), child.id), 0, "ledger belongs to covered escrow");
    }

    function test_V14_listOrderPaysFirstGrossBeforeNextAndCapsDuplicates() public {
        Plan memory first = _plan(keccak256("first covered"), 0);
        Plan memory second = _plan(keccak256("second covered"), 0);
        _fund(first.e, first.cfg);
        _fund(second.e, second.cfg);
        _buyerRelease(first);
        _buyerRelease(second);
        Plan memory main = _plan(JOB, 0);
        VNextOperatorBondVault.Covered[] memory list = new VNextOperatorBondVault.Covered[](3);
        list[0] = VNextOperatorBondVault.Covered(address(first.e), first.id);
        list[1] = list[0];
        list[2] = VNextOperatorBondVault.Covered(address(second.e), second.id);
        bytes32 b = _post(main, G + G / 2, list);
        for (uint256 i; i < 3; ++i) {
            vault.recordCovered(b, i);
        }
        _fund(main.e, main.cfg);
        _reclaim(main);
        _assertDistribution(b, G + G / 2, 0, 0);
        assertEq(vault.paidOf(address(first.e), first.id), G);
        assertEq(vault.paidOf(address(second.e), second.id), G / 2);
    }

    function test_V15_mainCloneWithTokensButNoFactoryFundingCannotSettle() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        usdc.mint(address(p.e), G);
        assertEq(factory.fundedEscrowOf(VNextSettlementLib.computePolicyKey(payer, operator, JOB)), address(0));
        vm.expectRevert(VNextOperatorBondVault.MainNotFunded.selector);
        vault.settle(b);
        assertFalse(vault.bondOf(b).closed);
    }

    function test_V15_coveredCloneWithoutFactoryFundingCannotBeRecorded() public {
        Plan memory child = _plan(keccak256("covered"), 0);
        Plan memory main = _plan(JOB, 0);
        bytes32 b = _post(main, G, _list(address(child.e), child.id));
        usdc.mint(address(child.e), G);
        vm.expectRevert(VNextOperatorBondVault.CoveredNotFactoryFunded.selector);
        vault.recordCovered(b, 0);
        assertFalse(vault.isRecorded(b, 0));
    }

    function test_V16_nonLeadRealOverturnBurnsAll() public {
        _useRealCohorts();
        Plan memory p = _plan(JOB, 1);
        bytes32 b = _post(p, G, _empty());
        _fund(p.e, p.cfg);
        _realAccept(p);
        _challenge(p.e, p.id);
        _realAdjudicate(p, O5_ADJ_ROLE_APPEAL, O5_ADJ_OVERTURN);
        p.e.resolveEscalation(p.id, O5_ADJ_ROLE_APPEAL);
        _assertDistribution(b, 0, 0, G);
    }

    function test_V16_nonLeadRefundWithoutFindingReturnsAll() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        _fund(p.e, p.cfg);
        _reclaim(p);
        _assertDistribution(b, 0, G, 0);
    }

    function test_V16_nonLeadReleaseIgnoresOverturnRecord() public {
        // A real cohort cannot add an appeal record after release; inject the irrelevant terminal record.
        Plan memory p = _plan(JOB, 1);
        bytes32 b = _post(p, G, _empty());
        _fund(p.e, p.cfg);
        _acceptNow(p.e, p.id);
        _challenge(p.e, p.id);
        (,,,,, uint64 anchor,) = p.e.settlement(p.id);
        vm.warp(uint256(anchor) + AW);
        p.e.finalize(p.id);
        escalation.setAdjudication(
            p.id,
            O5_ADJ_ROLE_APPEAL,
            address(p.e),
            anchor,
            O5AdjudicationRecord({
                adjudicationId: keccak256("irrelevant overturn"),
                reviewedAssertionId: ASSERTION_1,
                escrow: address(p.e),
                decidedAt: anchor,
                role: O5_ADJ_ROLE_APPEAL,
                outcome: O5_ADJ_OVERTURN
            })
        );
        assertEq(uint256(p.e.unitState(p.id)), 8);
        _assertDistribution(b, 0, G, 0);
    }

    function test_V17_secondSettleReverts() public {
        Case memory c = _refundLead(2 * G, false);
        vault.settle(c.bond);
        vm.expectRevert(VNextOperatorBondVault.BondClosed.selector);
        vault.settle(c.bond);
    }

    function test_V17_withdrawAfterSettleReverts() public {
        Case memory c = _refundLead(2 * G, false);
        vault.settle(c.bond);
        vm.expectRevert(VNextOperatorBondVault.BondClosed.selector);
        vault.withdrawUnfunded(c.bond);
    }

    function test_V17_settleAfterWithdrawReverts() public {
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        vm.warp(p.cfg[0].reclaimAt);
        vault.withdrawUnfunded(b);
        vm.expectRevert(VNextOperatorBondVault.BondClosed.selector);
        vault.settle(b);
        vm.expectRevert(VNextOperatorBondVault.BondClosed.selector);
        vault.withdrawUnfunded(b);
    }

    function _conservation(bytes32[] memory bonds) internal view {
        uint256 liability = vault.owedOf(payer) + vault.owedOf(depositor) + vault.owedOf(SINK);
        for (uint256 i; i < bonds.length; ++i) {
            VNextOperatorBondVault.Bond memory b = vault.bondOf(bonds[i]);
            if (!b.closed) liability += b.amount;
        }
        assertEq(usdc.balanceOf(address(vault)), liability, "open collateral plus unpaid legs");
    }

    function _fuzzOutcome(Plan memory p, uint8 outcome) internal {
        if (outcome == 0) return; // deadline refund is applied after every other assertion is prepared
        _realAccept(p);
        if (outcome == 1) {
            vm.warp(block.timestamp + CW);
            p.e.finalize(p.id);
        } else {
            _challenge(p.e, p.id);
            _realAdjudicate(p, O5_ADJ_ROLE_APPEAL, O5_ADJ_OVERTURN);
            p.e.resolveEscalation(p.id, O5_ADJ_ROLE_APPEAL);
        }
    }

    function test_V18_fuzzConservationAfterEveryStep(uint96 rawA, uint96 rawB, uint256 seed) public {
        _useRecipientToken();
        _useRealCohorts();
        uint256 a = bound(uint256(rawA), 1, 4 * G);
        uint256 b = bound(uint256(rawB), 1, 4 * G);
        Plan memory released = _plan(keccak256("released covered"), 0);
        Plan memory refunded = _plan(keccak256("refunded covered"), 0);
        _fund(released.e, released.cfg);
        _fund(refunded.e, refunded.cfg);
        _buyerRelease(released);
        Plan[] memory mains = new Plan[](3);
        mains[0] = _plan(JOB, 1);
        mains[1] = _plan(keccak256("fuzz main two"), 1);
        mains[2] = _plan(keccak256("fuzz unfunded"), 0);
        VNextOperatorBondVault.Covered[] memory list = new VNextOperatorBondVault.Covered[](seed % 7);
        for (uint256 i; i < list.length; ++i) {
            uint256 choice = (seed >> (i * 3)) % 4;
            if (choice == 0 || choice == 1) list[i] = VNextOperatorBondVault.Covered(address(released.e), released.id);
            if (choice == 2) list[i] = VNextOperatorBondVault.Covered(address(refunded.e), refunded.id);
            if (choice == 3) list[i] = VNextOperatorBondVault.Covered(stranger, keccak256("unrecorded"));
        }
        bytes32[] memory bonds = new bytes32[](3);
        bonds[0] = _post(mains[0], a, list);
        _conservation(bonds);
        bonds[1] = _post(mains[1], b, list);
        _conservation(bonds);
        bonds[2] = _post(mains[2], a + b, _empty());
        _conservation(bonds);
        for (uint256 j; j < 2; ++j) {
            for (uint256 i; i < list.length; ++i) {
                if (list[i].escrow != stranger) vault.recordCovered(bonds[j], i);
                _conservation(bonds);
            }
            _fund(mains[j].e, mains[j].cfg);
            _conservation(bonds);
        }
        uint8 first = uint8((seed >> 30) % 3);
        uint8 second = uint8((seed >> 32) % 3);
        _fuzzOutcome(mains[0], first);
        _conservation(bonds);
        _fuzzOutcome(mains[1], second);
        _conservation(bonds);
        _reclaim(refunded);
        if (first == 0) mains[0].e.reclaimAfterDeadline(mains[0].id);
        if (second == 0) mains[1].e.reclaimAfterDeadline(mains[1].id);
        _conservation(bonds);
        recipientToken.refuse(payer, seed & 1 != 0);
        recipientToken.refuse(depositor, seed & 2 != 0);
        recipientToken.refuse(SINK, seed & 4 != 0);
        vault.settle(bonds[0]);
        _conservation(bonds);
        vault.withdrawUnfunded(bonds[2]);
        _conservation(bonds);
        vault.settle(bonds[1]);
        _conservation(bonds);
        address[3] memory recipients = [payer, depositor, SINK];
        for (uint256 i; i < recipients.length; ++i) {
            address to = recipients[i];
            uint256 owed = vault.owedOf(to);
            if (owed == 0) continue;
            vm.expectRevert(VNextOperatorBondVault.ClaimStillUnpayable.selector);
            vault.discharge(to);
            _conservation(bonds);
            recipientToken.refuse(to, false);
            vault.discharge(to);
            assertEq(vault.owedOf(to), 0);
            _conservation(bonds);
        }
        assertEq(usdc.balanceOf(address(vault)), 0);
    }

    function test_V19_vaultFitsRuntimeLimit() public {
        _ensureVault();
        assertLt(address(vault).code.length, 24_576);
    }

    function test_V20_realAppliedAppealAfterDisableOnExcludedUnitReturnsRest() public {
        _useRecipientToken();
        _useRealCohorts();
        Case memory c;
        c.child = _plan(keccak256("covered"), 0);
        _fund(c.child.e, c.child.cfg);
        _buyerRelease(c.child);
        c.main = _plan(JOB, 1);
        c.bond = _post(c.main, 2 * G, _list(address(c.child.e), c.child.id));
        vault.recordCovered(c.bond, 0);
        _fund(c.main.e, c.main.cfg);
        // Acceptance is just before the cutoff; a disable inside the appeal cannot fit a full review.
        vm.warp(c.main.cfg[0].reclaimAt - CW - AW - 1);
        _realAccept(c.main);
        _challenge(c.main.e, c.main.id);
        (,,,,, uint64 anchor,) = c.main.e.settlement(c.main.id);
        vm.warp(uint256(anchor) + 3 days);
        uint64 d = _disableReal();
        assertLt(d, uint256(anchor) + AW);
        assertGt(uint256(d) + EW, c.main.cfg[0].reclaimAt);
        assertEq(c.main.e.emergencyAnchorOf(c.main.id), 0, "reclaimAt excludes this emergency");
        vm.warp(uint256(d) + 1);
        O5AdjudicationRecord memory r = _realAdjudicate(c.main, O5_ADJ_ROLE_APPEAL, O5_ADJ_OVERTURN);
        assertGt(r.decidedAt, d);
        c.main.e.resolveEscalation(c.main.id, O5_ADJ_ROLE_APPEAL);
        assertEq(uint256(c.main.e.unitState(c.main.id)), 9, "escrow applies the same record");
        _assertDistribution(c.bond, G, G, 0);
    }

    function test_V21_missingBackedUnitCannotSettleButCanWithdraw() public {
        Plan memory p = _plan(JOB, 0);
        p.id = keccak256("missing backed unit");
        bytes32 b = _post(p, G, _empty());
        _fund(p.e, p.cfg);
        assertFalse(p.e.unitExists(p.id));
        vm.expectRevert(VNextOperatorBondVault.BackedUnitMissing.selector);
        vault.settle(b);
        vm.warp(p.cfg[0].reclaimAt);
        vm.prank(stranger);
        vault.withdrawUnfunded(b);
        assertEq(usdc.balanceOf(depositor), G);
        assertTrue(vault.bondOf(b).closed);
    }

    function test_V21_missingMainEntryAndUnrecordedOtherEntryAreSkippedWithoutReads() public {
        Plan memory p = _plan(JOB, 0);
        VNextOperatorBondVault.Covered[] memory list = new VNextOperatorBondVault.Covered[](2);
        bytes32 missing = keccak256("missing covered unit");
        list[0] = VNextOperatorBondVault.Covered(address(p.e), missing);
        list[1] = VNextOperatorBondVault.Covered(stranger, missing);
        bytes32 b = _post(p, G, list);
        _fund(p.e, p.cfg);
        _reclaim(p);
        vm.mockCallRevert(address(p.e), abi.encodeCall(VNextSettlementEscrow.unitState, (missing)), bytes("must skip"));
        // stranger has no code: any attempt to decode a getter on it would also fail.
        _assertDistribution(b, 0, G, 0);
    }

    function _readFailure(bool primaryRead) internal {
        // The mock keeps an otherwise valid terminal record available while a read is made transiently unreadable.
        (Case memory c,, uint64 anchor) = _mockRefundRecord(O5_ADJ_ROLE_APPEAL);
        if (primaryRead) {
            vm.mockCallRevert(
                address(attester), abi.encodeCall(IOracleAttester.disabledAt, ()), bytes("primary unreadable")
            );
        } else {
            vm.mockCallRevert(
                address(escalation),
                abi.encodeCall(
                    IOracleAttester.adjudicationOf, (c.main.id, O5_ADJ_ROLE_APPEAL, address(c.main.e), anchor)
                ),
                bytes("record unreadable")
            );
        }
        uint256 p0 = usdc.balanceOf(payer);
        uint256 d0 = usdc.balanceOf(depositor);
        uint256 s0 = usdc.balanceOf(SINK);
        vm.expectRevert(primaryRead ? bytes("primary unreadable") : bytes("record unreadable"));
        vault.settle(c.bond);
        assertFalse(vault.bondOf(c.bond).closed);
        assertEq(vault.paidOf(address(c.child.e), c.child.id), 0);
        assertEq(vault.owedOf(payer), 0);
        assertEq(usdc.balanceOf(address(vault)), 2 * G);
        assertEq(usdc.balanceOf(payer), p0);
        assertEq(usdc.balanceOf(depositor), d0);
        assertEq(usdc.balanceOf(SINK), s0);
        vm.clearMockedCalls();
        _assertDistribution(c.bond, G, 0, G);
    }

    function test_V22_disabledAtRevertRollsBackAndRetrySucceeds() public {
        _readFailure(true);
    }

    function test_V22_adjudicationReadRevertRollsBackAndRetrySucceeds() public {
        _readFailure(false);
    }

    function test_V23_refusedPayerIsOwedWhileBurnLandsAndBondCloses() public {
        Case memory c = _realLead(true);
        _realAdjudicate(c.main, O5_ADJ_ROLE_APPEAL, O5_ADJ_OVERTURN);
        c.main.e.resolveEscalation(c.main.id, O5_ADJ_ROLE_APPEAL);
        recipientToken.refuse(payer, true);
        uint256 p0 = usdc.balanceOf(payer);
        uint256 s0 = usdc.balanceOf(SINK);
        vault.settle(c.bond);
        assertTrue(vault.bondOf(c.bond).closed);
        assertEq(vault.paidOf(address(c.child.e), c.child.id), G);
        assertEq(vault.owedOf(payer), G);
        assertEq(vault.owedOf(SINK), 0);
        assertEq(usdc.balanceOf(payer), p0);
        assertEq(usdc.balanceOf(SINK) - s0, G);
        assertEq(usdc.balanceOf(address(vault)), G);
    }

    function test_V23_refusedBurnIsOwedWhilePayerLands() public {
        Case memory c = _realLead(true);
        _realAdjudicate(c.main, O5_ADJ_ROLE_APPEAL, O5_ADJ_OVERTURN);
        c.main.e.resolveEscalation(c.main.id, O5_ADJ_ROLE_APPEAL);
        recipientToken.refuse(SINK, true);
        uint256 p0 = usdc.balanceOf(payer);
        vault.settle(c.bond);
        assertEq(usdc.balanceOf(payer) - p0, G);
        assertEq(vault.owedOf(SINK), G);
        assertEq(vault.owedOf(payer), 0);
        assertTrue(vault.bondOf(c.bond).closed);
        vm.expectRevert(VNextOperatorBondVault.ClaimStillUnpayable.selector);
        vault.discharge(SINK);
        assertEq(vault.owedOf(SINK), G);
        recipientToken.refuse(SINK, false);
        uint256 beforeSink = usdc.balanceOf(SINK);
        vault.discharge(SINK);
        assertEq(usdc.balanceOf(SINK) - beforeSink, G);
        assertEq(vault.owedOf(SINK), 0);
    }

    function _refusedReturn() internal returns (Case memory c) {
        _useRecipientToken();
        c = _refundLead(2 * G, false);
        recipientToken.refuse(depositor, true);
        uint256 p0 = usdc.balanceOf(payer);
        vault.settle(c.bond);
        assertEq(usdc.balanceOf(payer) - p0, G);
        assertEq(vault.owedOf(depositor), G);
        assertEq(vault.owedOf(payer), 0);
        assertTrue(vault.bondOf(c.bond).closed);
    }

    function test_V23_refusedReturnIsOwedWhilePayerLands() public {
        _refusedReturn();
        assertEq(usdc.balanceOf(address(vault)), G);
    }

    function test_V23_dischargeRefusesThenPaysExactlyOnceAndClearsDebt() public {
        _refusedReturn();
        uint256 d0 = usdc.balanceOf(depositor);
        vm.prank(stranger);
        vm.expectRevert(VNextOperatorBondVault.ClaimStillUnpayable.selector);
        vault.discharge(depositor);
        assertEq(vault.owedOf(depositor), G);
        assertEq(usdc.balanceOf(depositor), d0);
        recipientToken.refuse(depositor, false);
        vm.prank(stranger);
        vault.discharge(depositor);
        assertEq(vault.owedOf(depositor), 0);
        assertEq(usdc.balanceOf(depositor) - d0, G);
        assertEq(usdc.balanceOf(address(vault)), 0);
        vm.expectRevert(VNextOperatorBondVault.NothingOwed.selector);
        vault.discharge(depositor);
        assertEq(usdc.balanceOf(depositor) - d0, G);
    }

    function test_V23_withdrawToRefusedDepositorIsOwedAndRecoverable() public {
        _useRecipientToken();
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        recipientToken.refuse(depositor, true);
        vm.warp(p.cfg[0].reclaimAt);
        vm.prank(stranger);
        vault.withdrawUnfunded(b);
        assertTrue(vault.bondOf(b).closed);
        assertEq(vault.owedOf(depositor), G);
        assertEq(usdc.balanceOf(address(vault)), G);
        recipientToken.refuse(depositor, false);
        vault.discharge(depositor);
        assertEq(vault.owedOf(depositor), 0);
        assertEq(usdc.balanceOf(depositor), G);
    }

    function _badTransfer(uint8 mode, bytes4 expectedError) internal {
        _useRecipientToken();
        Case memory c = _refundLead(2 * G, false);
        recipientToken.setMode(mode);
        uint256 p0 = usdc.balanceOf(payer);
        uint256 d0 = usdc.balanceOf(depositor);
        vm.expectRevert(expectedError);
        vault.settle(c.bond);
        assertFalse(vault.bondOf(c.bond).closed);
        assertEq(vault.paidOf(address(c.child.e), c.child.id), 0);
        assertEq(vault.owedOf(payer), 0);
        assertEq(vault.owedOf(depositor), 0);
        assertEq(usdc.balanceOf(address(vault)), 2 * G);
        assertEq(usdc.balanceOf(payer), p0);
        assertEq(usdc.balanceOf(depositor), d0);
        recipientToken.setMode(0);
        _assertDistribution(c.bond, G, G, 0);
    }

    function test_V23_falseReturnWithoutMoveRevertsWholeCall() public {
        _badTransfer(1, VNextOperatorBondVault.NonCanonicalTransferReturn.selector);
    }

    function test_V23_falseReturnWithMoveRevertsWholeCall() public {
        _badTransfer(3, VNextOperatorBondVault.NonCanonicalTransferReturn.selector);
    }

    function test_V23_wrongDeltaRevertsWholeCall() public {
        _badTransfer(2, VNextOperatorBondVault.WrongTransferDelta.selector);
    }

    function test_V23_nonCanonicalTrueAndMalformedReturnRevertWholeCall() public {
        _badTransfer(6, VNextOperatorBondVault.NonCanonicalTransferReturn.selector);
    }

    function test_V23_shortReturnRevertsWholeCall() public {
        _badTransfer(7, VNextOperatorBondVault.NonCanonicalTransferReturn.selector);
    }

    function test_V23_emptyReturnWithExactDeltasDischarges() public {
        _useRecipientToken();
        Case memory c = _refundLead(2 * G, false);
        recipientToken.setMode(5);
        _assertDistribution(c.bond, G, G, 0);
        assertEq(vault.owedOf(payer) + vault.owedOf(depositor), 0);
    }

    function test_V23_badSecondLegRollsBackFirstLegAndLedger() public {
        _useRecipientToken();
        Case memory c = _refundLead(2 * G, false);
        recipientToken.resetLog();
        recipientToken.setRecipientMode(depositor, 2);
        uint256 p0 = usdc.balanceOf(payer);
        vm.expectRevert(VNextOperatorBondVault.WrongTransferDelta.selector);
        vault.settle(c.bond);
        assertEq(usdc.balanceOf(payer), p0, "first transfer rolls back with second");
        assertFalse(vault.bondOf(c.bond).closed);
        assertEq(vault.paidOf(address(c.child.e), c.child.id), 0);
        assertEq(vault.owedOf(payer) + vault.owedOf(depositor), 0);
        assertEq(recipientToken.logLength(), 0);
        assertEq(usdc.balanceOf(address(vault)), 2 * G);
        recipientToken.setRecipientMode(depositor, 0);
        _assertDistribution(c.bond, G, G, 0);
    }

    function test_V23_badWithdrawTransferRollsBackClose() public {
        _useRecipientToken();
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        vm.warp(p.cfg[0].reclaimAt);
        recipientToken.setMode(1);
        vm.expectRevert(VNextOperatorBondVault.NonCanonicalTransferReturn.selector);
        vault.withdrawUnfunded(b);
        assertFalse(vault.bondOf(b).closed);
        assertEq(vault.owedOf(depositor), 0);
        recipientToken.setMode(2);
        vm.expectRevert(VNextOperatorBondVault.WrongTransferDelta.selector);
        vault.withdrawUnfunded(b);
        assertFalse(vault.bondOf(b).closed);
        assertEq(usdc.balanceOf(address(vault)), G);
    }

    function test_V23_badDischargeRestoresDebtAndBalance() public {
        _refusedReturn();
        recipientToken.refuse(depositor, false);
        recipientToken.setMode(3);
        uint256 d0 = usdc.balanceOf(depositor);
        vm.expectRevert(VNextOperatorBondVault.NonCanonicalTransferReturn.selector);
        vault.discharge(depositor);
        assertEq(vault.owedOf(depositor), G);
        assertEq(usdc.balanceOf(depositor), d0);
        recipientToken.setMode(2);
        vm.expectRevert(VNextOperatorBondVault.WrongTransferDelta.selector);
        vault.discharge(depositor);
        assertEq(vault.owedOf(depositor), G);
        assertEq(usdc.balanceOf(address(vault)), G);
        recipientToken.setMode(0);
        vault.discharge(depositor);
        assertEq(vault.owedOf(depositor), 0);
    }

    function test_V23_dischargeRejectsVaultRecipientBeforeTokenTransfer() public {
        _ensureVault();
        // No entry point can create this debt to the vault itself.
        stdStorage.target(stdstore, address(vault));
        stdStorage.sig(stdstore, vault.owedOf.selector);
        stdStorage.with_key(stdstore, address(vault));
        stdStorage.checked_write(stdstore, G);
        usdc.mint(address(vault), G);
        uint256 balanceBefore = usdc.balanceOf(address(vault));
        assertEq(vault.owedOf(address(vault)), G);

        vm.expectCall(address(usdc), abi.encodeCall(IERC20.transfer, (address(vault), G)), uint64(0));
        vm.expectRevert(bytes4(keccak256("InvalidRecipient()")));
        vault.discharge(address(vault));
        assertEq(vault.owedOf(address(vault)), G);
        assertEq(usdc.balanceOf(address(vault)), balanceBefore);
    }

    function test_V23_paidLegNeverBecomesOwedAndRepeatedDebtsAccumulate() public {
        _useRecipientToken();
        Plan memory p1 = _plan(JOB, 0);
        Plan memory p2 = _plan(keccak256("second unfunded"), 0);
        bytes32 b1 = _post(p1, G, _empty());
        bytes32 b2 = _post(p2, G + 1, _empty());
        vm.warp(p1.cfg[0].reclaimAt);
        recipientToken.refuse(depositor, true);
        vault.withdrawUnfunded(b1);
        vault.withdrawUnfunded(b2);
        assertEq(vault.owedOf(depositor), 2 * G + 1);
        recipientToken.refuse(depositor, false);
        vault.discharge(depositor);
        assertEq(vault.owedOf(depositor), 0);
        assertEq(usdc.balanceOf(depositor), 2 * G + 1);
    }

    function test_V23_postGuardBlocksReentrantRecording() public {
        _useRecipientToken();
        Plan memory child = _plan(keccak256("covered"), 0);
        _fund(child.e, child.cfg);
        Plan memory main = _plan(JOB, 0);
        _ensureVault();
        bytes32 b = vault.bondIdOf(address(main.e), main.id, depositor);
        recipientToken.setCallback(
            address(vault), abi.encodeCall(VNextOperatorBondVault.recordCovered, (b, 0)), b, address(child.e), child.id
        );
        _post(main, G, _list(address(child.e), child.id));
        assertFalse(recipientToken.callbackSucceeded());
        assertEq(recipientToken.callbackError(), VNextOperatorBondVault.ReentrantCall.selector);
        assertFalse(vault.isRecorded(b, 0));
        vault.recordCovered(b, 0);
        assertTrue(vault.isRecorded(b, 0));
    }

    function test_V23_settleGuardAndAccountingPrecedeTokenCallbacks() public {
        _useRecipientToken();
        Case memory c = _refundLead(2 * G, false);
        recipientToken.setCallback(
            address(vault),
            abi.encodeCall(VNextOperatorBondVault.settle, (c.bond)),
            c.bond,
            address(c.child.e),
            c.child.id
        );
        _assertDistribution(c.bond, G, G, 0);
        assertFalse(recipientToken.callbackSucceeded());
        assertEq(recipientToken.callbackError(), VNextOperatorBondVault.ReentrantCall.selector);
        assertTrue(recipientToken.callbackClosed());
        assertEq(recipientToken.callbackPaid(), G);
    }

    function test_V23_withdrawAndDischargeUseSameGuard() public {
        _useRecipientToken();
        Plan memory p = _plan(JOB, 0);
        bytes32 b = _post(p, G, _empty());
        vm.warp(p.cfg[0].reclaimAt);
        recipientToken.setCallback(
            address(vault), abi.encodeCall(VNextOperatorBondVault.withdrawUnfunded, (b)), b, address(p.e), p.id
        );
        vault.withdrawUnfunded(b);
        assertEq(recipientToken.callbackError(), VNextOperatorBondVault.ReentrantCall.selector);
        assertTrue(recipientToken.callbackClosed());
        recipientToken.setCallback(address(0), bytes(""), b, address(p.e), p.id);
        Plan memory next = _plan(keccak256("owed for guard"), 0);
        bytes32 owedBond = _postAt(next, G, uint64(block.timestamp), _empty());
        recipientToken.refuse(depositor, true);
        vault.withdrawUnfunded(owedBond);
        recipientToken.refuse(depositor, false);
        recipientToken.setCallback(
            address(vault),
            abi.encodeCall(VNextOperatorBondVault.discharge, (depositor)),
            owedBond,
            address(next.e),
            next.id
        );
        vault.discharge(depositor);
        assertEq(recipientToken.callbackError(), VNextOperatorBondVault.ReentrantCall.selector);
        assertEq(vault.owedOf(depositor), 0);
    }
}
