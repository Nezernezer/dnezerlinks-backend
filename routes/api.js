const express = require('express');
const router = express.Router();
const { checkUserActivityGuard, extractAmount } = require('../userActivityGuard');

const activityGuard = checkUserActivityGuard(extractAmount);

function guardPostTransactions(req, res, next) {
    if (
        req.method === 'GET' ||
        req.method === 'OPTIONS' ||
        req.method === 'HEAD' ||
        req.path.includes('/search-user')
    ) {
        return next();
    }
    return activityGuard(req, res, next);
}

// Excluded from restriction guard (funding, webhooks, admin, balance reads)
router.use('/account', require('./accountRoutes'));
router.use('/webhook', require('./webhookRoutes'));
router.use('/admin', require('./adminRoutes'));
router.use('/balance', require('./balanceRoutes'));

// Protected service routes
router.use('/airtime', guardPostTransactions, require('./airtimeRoutes'));
router.use('/data', guardPostTransactions, require('./dataRoutes'));
router.use('/cabletv', guardPostTransactions, require('./cabletvRoutes'));
router.use('/exampin', guardPostTransactions, require('./exampinRoutes'));
router.use('/bulksms', guardPostTransactions, require('./bulksmsRoutes'));
router.use('/rechargepin', guardPostTransactions, require('./rechargepinRoutes'));
router.use('/electricity', guardPostTransactions, require('./electricityRoutes'));
router.use('/airtimeswap', guardPostTransactions, require('./bettingRoutes'));
router.use('/sendmoney', guardPostTransactions, require('./sendmoneyRoutes'));
router.use('/customname', guardPostTransactions, require('./customnameRoutes'));

module.exports = router;
