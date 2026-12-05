// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "./interfaces/IERC20.sol";
import {SafeERC20} from "./libraries/SafeERC20.sol";
import {VNextSettlementLib, PolicyIdentity, UnitState} from "./libraries/VNextSettlementLib.sol";
import {O5AdjudicationRecord, O5_ADJ_ROLE_APPEAL, O5_ADJ_ROLE_EMERGENCY, O5_ADJ_OVERTURN} from "./O5Types.sol";
import {IOracleAttester} from "./interfaces/IOracleAttester.sol";

/// @dev All money-path reads use STATICCALL, including reads of untrusted covered addresses.
interface IOperatorBondEscrow {
    function USDC() external view returns (address);
    function authorizedOracle() external view returns (address);
    function escalationAttester() external view returns (address);
    function payer() external view returns (address);
    function operator() external view returns (address);
    function jobIdHash() external view returns (bytes32);
    function unitExists(bytes32 unitId) external view returns (bool);
    function unitState(bytes32 unitId) external view returns (UnitState);
    function feeAmountsOf(bytes32 unitId) external view returns (uint256 g, uint256 f, uint256 n);
    function settlement(bytes32 unitId)
        external
        view
        returns (
            UnitState state,
            uint64 assertedAt,
            bytes32 acceptedId,
            bool backupLane,
            address challenger,
            uint64 challengedAt,
            uint256 bond
        );
}

interface IOperatorBondFactory {
    function implementation() external view returns (address);
    function fundedEscrowOf(bytes32 policyKey) external view returns (address);
    function predictEscrow(PolicyIdentity calldata p) external view returns (address);
}

/// @notice Pre-funded operator collateral, independent of the escrow's job and challenge buckets.
contract VNextOperatorBondVault {
    using SafeERC20 for IERC20;

    address public immutable FACTORY;
    address public immutable TOKEN;
    uint256 public constant MAX_COVERED = 64;

    struct Covered {
        address escrow;
        bytes32 unitId;
    }

    struct Bond {
        address escrow;
        bytes32 unitId;
        address depositor;
        address payer;
        bytes32 policyKey;
        uint256 amount;
        uint64 fundBy;
        bool closed;
    }

    mapping(bytes32 => Bond) private _bonds;
    mapping(bytes32 => Covered[]) private _covered;
    mapping(bytes32 => mapping(uint256 => bool)) private _recorded;
    mapping(address => mapping(bytes32 => uint256)) public paidOf;
    mapping(address => uint256) public owedOf;
    uint256 private _entered;

    event Posted(
        bytes32 indexed bondId, address indexed depositor, address indexed escrow, bytes32 unitId, uint256 amount
    );
    event Recorded(bytes32 indexed bondId, uint256 index);
    event Withdrawn(bytes32 indexed bondId);
    event Settled(bytes32 indexed bondId, uint256 payerPaid, uint256 rest, bool burned);
    event Owed(address indexed recipient, uint256 amount);
    event Discharged(address indexed recipient, uint256 amount);

    error ZeroFactory();
    error ZeroToken();
    error TokenMismatch();
    error ReentrantCall();
    error ZeroAmount();
    error TooManyCovered();
    error BondAlreadyExists();
    error BondNotFound();
    error BondClosed();
    error IndexOutOfBounds();
    error AlreadyRecorded();
    error MainAlreadyFunded();
    error CoveredNotFactoryFunded();
    error CoveredPayerMismatch();
    error CoveredUnitMissing();
    error FundingWindowOpen();
    error BackedUnitFunded();
    error MainNotFunded();
    error BackedUnitMissing();
    error MainStillLive();
    error CoveredStillLive();
    error WrongPullDelta();
    error BalanceReadFailed();
    error InsufficientLocalBalance();
    error ContradictoryTokenState();
    error NonCanonicalTransferReturn();
    error WrongTransferDelta();
    error InvalidRecipient();
    error NothingOwed();
    error ClaimStillUnpayable();

    constructor(address factory_, address token_) {
        if (factory_ == address(0)) revert ZeroFactory();
        if (token_ == address(0)) revert ZeroToken();
        if (IOperatorBondEscrow(IOperatorBondFactory(factory_).implementation()).USDC() != token_) {
            revert TokenMismatch();
        }
        FACTORY = factory_;
        TOKEN = token_;
    }

    modifier nonReentrant() {
        if (_entered != 0) revert ReentrantCall();
        _entered = 1;
        _;
        _entered = 0;
    }

    function bondIdOf(address escrow, bytes32 unitId, address depositor) public pure returns (bytes32) {
        return keccak256(abi.encode(escrow, unitId, depositor));
    }

    function bondOf(bytes32 bondId) external view returns (Bond memory) {
        return _bonds[bondId];
    }

    function coveredOf(bytes32 bondId) external view returns (Covered[] memory) {
        return _covered[bondId];
    }

    function isRecorded(bytes32 bondId, uint256 index) external view returns (bool) {
        return _recorded[bondId][index];
    }

    function post(PolicyIdentity calldata p, bytes32 unitId, uint256 amount, uint64 fundBy, Covered[] calldata covered)
        external
        nonReentrant
        returns (bytes32 bondId)
    {
        if (amount == 0) revert ZeroAmount();
        if (covered.length > MAX_COVERED) revert TooManyCovered();
        address escrow = IOperatorBondFactory(FACTORY).predictEscrow(p);
        bondId = bondIdOf(escrow, unitId, msg.sender);
        if (_bonds[bondId].amount != 0) revert BondAlreadyExists();
        _bonds[bondId] = Bond({
            escrow: escrow,
            unitId: unitId,
            depositor: msg.sender,
            payer: p.payer,
            policyKey: VNextSettlementLib.computePolicyKey(p.payer, p.operator, p.jobIdHash),
            amount: amount,
            fundBy: fundBy,
            closed: false
        });
        for (uint256 i; i < covered.length; ++i) {
            _covered[bondId].push(covered[i]);
        }
        uint256 beforeBalance = _safeBalanceOf(address(this));
        IERC20(TOKEN).safeTransferFrom(msg.sender, address(this), amount);
        uint256 afterBalance = _safeBalanceOf(address(this));
        if (afterBalance < beforeBalance || afterBalance - beforeBalance != amount) revert WrongPullDelta();
        emit Posted(bondId, msg.sender, escrow, unitId, amount);
    }

    function recordCovered(bytes32 bondId, uint256 index) external nonReentrant {
        Bond storage b = _openBond(bondId);
        if (index >= _covered[bondId].length) revert IndexOutOfBounds();
        if (_recorded[bondId][index]) revert AlreadyRecorded();
        if (IOperatorBondFactory(FACTORY).fundedEscrowOf(b.policyKey) != address(0)) revert MainAlreadyFunded();
        Covered storage c = _covered[bondId][index];
        IOperatorBondEscrow e = IOperatorBondEscrow(c.escrow);
        address coveredPayer = e.payer();
        bytes32 key = VNextSettlementLib.computePolicyKey(coveredPayer, e.operator(), e.jobIdHash());
        if (IOperatorBondFactory(FACTORY).fundedEscrowOf(key) != c.escrow) revert CoveredNotFactoryFunded();
        if (coveredPayer != b.payer) revert CoveredPayerMismatch();
        if (!e.unitExists(c.unitId)) revert CoveredUnitMissing();
        _recorded[bondId][index] = true;
        emit Recorded(bondId, index);
    }

    function withdrawUnfunded(bytes32 bondId) external nonReentrant {
        Bond storage b = _openBond(bondId);
        if (block.timestamp < b.fundBy) revert FundingWindowOpen();
        if (
            IOperatorBondFactory(FACTORY).fundedEscrowOf(b.policyKey) == b.escrow
                && IOperatorBondEscrow(b.escrow).unitExists(b.unitId)
        ) revert BackedUnitFunded();
        b.closed = true;
        _payOrOwe(b.depositor, b.amount);
        emit Withdrawn(bondId);
    }

    function settle(bytes32 bondId) external nonReentrant {
        Bond storage b = _openBond(bondId);
        if (IOperatorBondFactory(FACTORY).fundedEscrowOf(b.policyKey) != b.escrow) revert MainNotFunded();
        IOperatorBondEscrow e = IOperatorBondEscrow(b.escrow);
        if (!e.unitExists(b.unitId)) revert BackedUnitMissing();
        UnitState state = e.unitState(b.unitId);
        if (state < UnitState.RELEASE_ALLOCATED) revert MainStillLive();

        uint256 payerPaid;
        bool burned;
        if (!_released(state)) {
            payerPaid = _payerShare(bondId, b);
            burned = _finding(e, b.unitId);
        }
        uint256 rest = b.amount - payerPaid;
        // All accounting is committed before the first token call, including every shared loss cap.
        b.closed = true;
        _payOrOwe(b.payer, payerPaid);
        _payOrOwe(burned ? VNextSettlementLib.BURN_SINK : b.depositor, rest);
        emit Settled(bondId, payerPaid, rest, burned);
    }

    function discharge(address recipient) external nonReentrant {
        uint256 amount = owedOf[recipient];
        if (amount == 0) revert NothingOwed();
        owedOf[recipient] = 0;
        if (_tryTransferExact(recipient, amount) != TransferResult.DISCHARGE) revert ClaimStillUnpayable();
        emit Discharged(recipient, amount);
    }

    function _openBond(bytes32 bondId) private view returns (Bond storage b) {
        b = _bonds[bondId];
        if (b.amount == 0) revert BondNotFound();
        if (b.closed) revert BondClosed();
    }

    function _released(UnitState state) private pure returns (bool) {
        return state == UnitState.RELEASE_ALLOCATED || state == UnitState.SETTLED_RELEASED;
    }

    function _payerShare(bytes32 bondId, Bond storage b) private returns (uint256 share) {
        Covered[] storage list = _covered[bondId];
        for (uint256 i; i < list.length; ++i) {
            Covered storage c = list[i];
            IOperatorBondEscrow e = IOperatorBondEscrow(c.escrow);
            if (c.escrow == b.escrow) {
                if (!e.unitExists(c.unitId)) continue;
            } else if (!_recorded[bondId][i]) {
                continue;
            }
            UnitState state = e.unitState(c.unitId);
            if (state >= UnitState.FUNDED_ACTIVE && state <= UnitState.BACKUP_ASSERTED) revert CoveredStillLive();
            if (!_released(state)) continue;
            (uint256 g,,) = e.feeAmountsOf(c.unitId);
            uint256 paid = paidOf[c.escrow][c.unitId];
            uint256 pay = g - paid;
            uint256 remaining = b.amount - share;
            if (pay > remaining) pay = remaining;
            paidOf[c.escrow][c.unitId] = paid + pay;
            share += pay;
        }
    }

    function _finding(IOperatorBondEscrow e, bytes32 unitId) private view returns (bool) {
        IOracleAttester attester = IOracleAttester(e.escalationAttester());
        (,, bytes32 acceptedId,,, uint64 challengedAt,) = e.settlement(unitId);
        uint64 d = IOracleAttester(e.authorizedOracle()).disabledAt();
        bool appeal;
        bool emergency;
        if (challengedAt != 0) {
            uint256 due = uint256(challengedAt) + VNextSettlementLib.APPEAL_WINDOW;
            if (d != 0 && d < due) due = d;
            appeal = _validRecord(
                attester.adjudicationOf(unitId, O5_ADJ_ROLE_APPEAL, address(e), challengedAt),
                address(e),
                acceptedId,
                O5_ADJ_ROLE_APPEAL,
                challengedAt,
                due
            );
        }
        if (d != 0) {
            emergency = _validRecord(
                attester.adjudicationOf(unitId, O5_ADJ_ROLE_EMERGENCY, address(e), d),
                address(e),
                acceptedId,
                O5_ADJ_ROLE_EMERGENCY,
                d,
                uint256(d) + VNextSettlementLib.EMERGENCY_REVIEW_WINDOW
            );
        }
        return appeal || emergency;
    }

    function _validRecord(
        O5AdjudicationRecord memory r,
        address escrow,
        bytes32 acceptedId,
        uint8 role,
        uint256 from,
        uint256 due
    ) private pure returns (bool) {
        return r.adjudicationId != bytes32(0) && r.escrow == escrow && r.role == role && r.outcome == O5_ADJ_OVERTURN
            && acceptedId != bytes32(0) && r.reviewedAssertionId == acceptedId && r.decidedAt >= from
            && r.decidedAt < due;
    }

    enum TransferResult {
        DISCHARGE,
        CLAIM
    }

    function _payOrOwe(address recipient, uint256 amount) private {
        if (amount == 0) return;
        if (_tryTransferExact(recipient, amount) == TransferResult.CLAIM) {
            owedOf[recipient] += amount;
            emit Owed(recipient, amount);
        }
    }

    /// @dev Frozen escrow transfer classifier: only a revert with no movement creates a claim.
    function _tryTransferExact(address recipient, uint256 amount) private returns (TransferResult) {
        if (recipient == address(this)) revert InvalidRecipient();
        uint256 vaultBefore = _safeBalanceOf(address(this));
        if (vaultBefore < amount) revert InsufficientLocalBalance();
        uint256 recipientBefore = _safeBalanceOf(recipient);
        (bool ok, bytes memory ret) = TOKEN.call(abi.encodeCall(IERC20.transfer, (recipient, amount)));
        uint256 vaultAfter = _safeBalanceOf(address(this));
        uint256 recipientAfter = _safeBalanceOf(recipient);
        if (!ok) {
            if (vaultAfter != vaultBefore || recipientAfter != recipientBefore) revert ContradictoryTokenState();
            return TransferResult.CLAIM;
        }
        bool accepted = ret.length == 0 || (ret.length == 32 && abi.decode(ret, (uint256)) == 1);
        if (!accepted) revert NonCanonicalTransferReturn();
        if (
            vaultAfter != vaultBefore - amount || recipientAfter < recipientBefore
                || recipientAfter - recipientBefore != amount
        ) revert WrongTransferDelta();
        return TransferResult.DISCHARGE;
    }

    function _safeBalanceOf(address account) private view returns (uint256 balance) {
        (bool ok, bytes memory ret) = TOKEN.staticcall(abi.encodeCall(IERC20.balanceOf, (account)));
        if (!ok || ret.length != 32) revert BalanceReadFailed();
        balance = abi.decode(ret, (uint256));
    }
}
