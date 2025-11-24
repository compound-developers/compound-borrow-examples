import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BigNumber, ethers } from 'ethers';

// --- CONFIGURATION CONSTANTS ---
// Mainnet RPC URL for local testing (e.g., using Anvil or a fork)
const RPC_URL = 'http://localhost:8545'; 

// Contract Addresses (Mainnet)
const CETH_ADDRESS = '0x4ddc2d193948926d02f9b1fe9e1daa0718270ed5'; // cETH
const COMPTROLLER_ADDRESS = '0x3d9819210a31b4961b30ef54be2aed79b9c9cd3b'; // Compound Comptroller
const PRICE_FEED_ADDRESS = '0x6d2299c48a8dd07a872fdd0f8233924872ad1071'; // Open Price Feed
const UNDERLYING_ADDRESS = '0x6B175474E89094C44Da98b954EedeAC495271d0F'; // DAI
const CTOKEN_ADDRESS = '0x5d3a536e4d6dbd6114cc1ead35777bab948e3643'; // cDAI

// Asset Details
const ASSET_NAME = 'DAI';
const UNDERLYING_DECIMALS = 18;
const ETH_DECIMALS = 18;
const CTOKEN_DECIMALS = 8; // cTokens typically have 8 decimals

// Amounts
const AMOUNT_TO_SUPPLY = 15; // 15 DAI to supply
const AMOUNT_TO_BORROW = 0.002; // 0.002 ETH to borrow

// --- HELPER FUNCTIONS ---

/**
 * Loads the private key from environment variables for security.
 * @returns {string} The private key.
 */
function getPrivateKey() {
    // SECURITY FIX: Never hardcode private keys.
    const privateKey = process.env.PRIVATE_KEY;
    if (!privateKey) {
        throw new Error("PRIVATE_KEY environment variable is not set. Please set it securely.");
    }
    return privateKey;
}

/**
 * Checks for a Compound Failure event in a transaction receipt.
 * @param {ethers.providers.TransactionReceipt} receipt 
 * @param {string} operation
 */
function checkCompoundFailure(receipt, operation) {
    const failureEvent = receipt.events?.find(e => e.event === 'Failure');
    if (failureEvent) {
        const errorCode = failureEvent.args.error.toString();
        throw new Error(
            `Compound ${operation} failed with error code: ${errorCode}.\n` +
            `Refer to: https://compound.finance/docs/ctokens#ctoken-error-codes`
        );
    }
}

/**
 * Logs current ETH, cToken, and Underlying token balances.
 */
const logBalances = async (walletAddress, provider, cToken, underlying) => {
    // Use ethers utilities for safe BigNumber handling
    const myWalletEthBalanceBN = await provider.getBalance(walletAddress);
    const myWalletCTokenBalanceBN = await cToken.callStatic.balanceOf(walletAddress);
    const myWalletUnderlyingBalanceBN = await underlying.callStatic.balanceOf(walletAddress);

    // Format for display
    const myWalletEthBalance = ethers.utils.formatEther(myWalletEthBalanceBN);
    const myWalletCTokenBalance = ethers.utils.formatUnits(myWalletCTokenBalanceBN, CTOKEN_DECIMALS);
    const myWalletUnderlyingBalance = ethers.utils.formatUnits(myWalletUnderlyingBalanceBN, UNDERLYING_DECIMALS);

    console.log("--- Balances ---");
    console.log("My Wallet's  ETH Balance:", myWalletEthBalance);
    console.log(`My Wallet's c${ASSET_NAME} Balance:`, myWalletCTokenBalance);
    console.log(`My Wallet's  ${ASSET_NAME} Balance:`, myWalletUnderlyingBalance);
    console.log("----------------\n");
};

// --- MAIN LOGIC ---

const main = async () => {
    // Load ABIs (assuming contracts.json structure is correct)
    const { cEthAbi, comptrollerAbi, priceFeedAbi, cErcAbi, erc20Abi } = require('../../contracts.json');
    
    const provider = new ethers.providers.JsonRpcProvider(RPC_URL);
    const privateKey = getPrivateKey();
    const wallet = new ethers.Wallet(privateKey, provider);
    const myWalletAddress = wallet.address;

    // Contract Instances
    const cEth = new ethers.Contract(CETH_ADDRESS, cEthAbi, wallet);
    const comptroller = new ethers.Contract(COMPTROLLER_ADDRESS, comptrollerAbi, wallet);
    const priceFeed = new ethers.Contract(PRICE_FEED_ADDRESS, priceFeedAbi, wallet);
    const underlying = new ethers.Contract(UNDERLYING_ADDRESS, erc20Abi, wallet);
    const cToken = new ethers.Contract(CTOKEN_ADDRESS, cErcAbi, wallet);

    await logBalances(myWalletAddress, provider, cToken, underlying);

    // Convert human-readable amount to BigNumber scaled to 18 decimals (DAI)
    const amountToSupplyBN = ethers.utils.parseUnits(AMOUNT_TO_SUPPLY.toString(), UNDERLYING_DECIMALS);

    // --- 1. APPROVE ---
    console.log(`Approving ${ASSET_NAME} to be transferred to the c${ASSET_NAME} contract...`);
    // NOTE: Use 'cTokenAddress' as the spender address for the underlying token (DAI).
    let approveTx = await underlying.approve(CTOKEN_ADDRESS, amountToSupplyBN);
    await approveTx.wait();
    console.log(`Approval successful. (Tx: ${approveTx.hash})\n`);

    // --- 2. MINT (SUPPLY) ---
    console.log(`Supplying ${ASSET_NAME} to the protocol as collateral...`);
    let mintTx = await cToken.mint(amountToSupplyBN);
    const mintReceipt = await mintTx.wait();
    checkCompoundFailure(mintReceipt, 'Mint (Supply)');
    console.log(`Supply successful. (Tx: ${mintTx.hash})\n`);

    await logBalances(myWalletAddress, provider, cToken, underlying);

    // --- 3. ENTER MARKET ---
    console.log('Entering market (via Comptroller contract) for cDAI as collateral...');
    const markets = [CTOKEN_ADDRESS]; // The cToken contract(s) for your collateral
    let enterMarketsTx = await comptroller.enterMarkets(markets);
    await enterMarketsTx.wait();
    console.log(`Entered market successfuly. (Tx: ${enterMarketsTx.hash})\n`);

    // --- 4. CALCULATE LIQUIDITY AND DISPLAY INFO ---
    
    // Get account liquidity (in ETH, scaled by 1e18)
    const [_, liquidityBN] = await comptroller.getAccountLiquidity(myWalletAddress);
    const liquidity = ethers.utils.formatEther(liquidityBN); // Format to standard ETH/DAI decimals (18)

    // Get collateral factor (as fixed-point number, scaled by 1e18)
    const [__, collateralFactorBN] = await comptroller.markets(CTOKEN_ADDRESS);
    const collateralFactor = ethers.utils.formatEther(collateralFactorBN.mul(100)); // Convert to percent

    // Get asset price (DAI price in USD, scaled by 1e6)
    let underlyingPriceInUsdBN = await priceFeed.price(ASSET_NAME);
    const underlyingPriceInUsd = ethers.utils.formatUnits(underlyingPriceInUsdBN, 6); // Price feed uses 6 decimals

    // Get ETH borrow rate (as fixed-point number, scaled by 1e18)
    let borrowRateBN = await cEth.borrowRatePerBlock();
    const borrowRate = ethers.utils.formatEther(borrowRateBN);

    console.log(`--- Borrowing Capacity ---`);
    console.log(`LIQUIDITY: ${liquidity} ETH (or USD value at current price) available for borrowing.`);
    console.log(`COLLATERAL FACTOR: ${collateralFactor}% of your supplied value is counted as collateral.`);
    console.log(`DAI PRICE: 1 ${ASSET_NAME} == ${parseFloat(underlyingPriceInUsd).toFixed(4)} USD`);
    console.log(`BORROW RATE: ${borrowRate} ETH per block.`);
    console.log(`\nWARNING: NEVER borrow near the maximum amount due to liquidation risk.`);

    // --- 5. BORROW ---
    const ethToBorrowBN = ethers.utils.parseEther(AMOUNT_TO_BORROW.toString());
    console.log(`\nNow attempting to borrow ${AMOUNT_TO_BORROW} ETH...`);
    
    let borrowTx = await cEth.borrow(ethToBorrowBN);
    const borrowReceipt = await borrowTx.wait();
    checkCompoundFailure(borrowReceipt, 'Borrow');
    console.log(`ETH borrow successful. (Tx: ${borrowTx.hash})\n`);

    await logBalances(myWalletAddress, provider, cToken, underlying);

    // Log current borrow balance
    let borrowBalanceBN = await cEth.callStatic.borrowBalanceCurrent(myWalletAddress);
    const borrowBalance = ethers.utils.formatEther(borrowBalanceBN);
    console.log(`Current ETH Borrow Balance: ${borrowBalance} ETH`);
    
    console.log(`\n--- Transaction Complete ---\n`);

    // --- 6. REPAY ---
    console.log(`Now repaying the borrow...`);

    // Repaying ETH requires sending ETH as value in the transaction
    const repayBorrowTx = await cEth.repayBorrow({
        value: ethToBorrowBN // Repay the exact amount borrowed
    });
    const repayReceipt = await repayBorrowTx.wait();
    
    checkCompoundFailure(repayReceipt, 'Repay Borrow');

    console.log(`Borrow repaid successfully. (Tx: ${repayBorrowTx.hash})\n`);
    await logBalances(myWalletAddress, provider, cToken, underlying);
};

// Execute main function and catch any top-level errors
main().catch((err) => {
    // Log the full stack trace for better debugging
    console.error('CRITICAL ERROR:', err.stack || err.message);
});
