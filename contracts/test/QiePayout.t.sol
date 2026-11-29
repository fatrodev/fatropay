// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {QiePayout} from "../QiePayout.sol";

contract RejectQie {
    receive() external payable { revert(); }
}

contract PayoutCaller {
    function pay(QiePayout payout, bytes32 id, address payable recipient) external payable {
        payout.pay{value: msg.value}(id, recipient);
    }
}

contract QiePayoutTest {
    QiePayout private payout;
    bytes32 private constant ID = bytes32(uint256(1));
    address payable private constant RECIPIENT = payable(address(0xBEEF));

    function setUp() public {
        payout = new QiePayout();
    }

    function testForwardsExactAmountAndRejectsDuplicateForSamePayer() public {
        uint256 beforeBalance = RECIPIENT.balance;
        payout.pay{value: 1 ether}(ID, RECIPIENT);
        require(payout.paid(address(this), ID));
        require(address(payout).balance == 0);
        try payout.pay{value: 1 ether}(ID, RECIPIENT) {
            revert("duplicate accepted");
        } catch (bytes memory reason) {
            require(bytes4(reason) == QiePayout.DuplicatePayout.selector);
        }
        require(RECIPIENT.balance == beforeBalance + 1 ether);
    }

    function testDistinctPayersCanUseTheSameId() public {
        PayoutCaller other = new PayoutCaller();
        payout.pay{value: 1 ether}(ID, RECIPIENT);
        other.pay{value: 1 ether}(payout, ID, RECIPIENT);
        require(payout.paid(address(other), ID));
    }

    function testRevertingRecipientAllowsRetry() public {
        try payout.pay{value: 1 ether}(ID, payable(address(new RejectQie()))) {
            revert("reverting recipient accepted");
        } catch (bytes memory reason) {
            require(bytes4(reason) == QiePayout.TransferFailed.selector);
        }
        require(!payout.paid(address(this), ID));
        payout.pay{value: 1 ether}(ID, RECIPIENT);
        require(payout.paid(address(this), ID));
    }

    function testInvalidRecipientAndAmountRevert() public {
        try payout.pay{value: 1 ether}(ID, payable(address(0))) {
            revert("zero recipient accepted");
        } catch (bytes memory reason) {
            require(bytes4(reason) == QiePayout.InvalidPayout.selector);
        }
        try payout.pay(ID, RECIPIENT) {
            revert("zero amount accepted");
        } catch (bytes memory reason) {
            require(bytes4(reason) == QiePayout.InvalidPayout.selector);
        }
        require(!payout.paid(address(this), ID));
    }
}
