const admin = require('firebase-admin');

const SUPPORT_ERROR_MESSAGE = "Something went wrong, please contact customer support.";

function isRestrictedUser(user = {}, now = Date.now()) {
    const statusLower = String(user.account_status || '').trim().toLowerCase();
    const suspendedUntil = Number(user.suspended_until || 0);
    const isBlocked = statusLower === 'blocked';
    const isSuspended = suspendedUntil > now || statusLower === 'suspended';
    const isFrozen = user.activities_frozen === true || statusLower === 'frozen';
    return isBlocked || isSuspended || isFrozen;
}

async function evaluateUserActivityGuard(uid, requiredAmount = 0) {
    if (!uid || String(uid).includes('.')) {
        return { allowed: false, status: 401, code: 'INVALID_SESSION', error: 'Invalid Session' };
    }

    const snap = await admin.database().ref(`users/${uid}`).once('value');
    const user = snap.val();

    if (!user) {
        return { allowed: false, status: 404, code: 'USER_NOT_FOUND', error: 'User record not found.' };
    }

    const balance = parseFloat(user.balance) || 0;
    const needed = Math.max(0, parseFloat(requiredAmount) || 0);

    // 1. Balance-first check
    if (needed > 0 && balance < needed) {
        return {
            allowed: false,
            status: 400,
            code: 'INSUFFICIENT_BALANCE',
            error: 'Insufficient balance.'
        };
    }

    // 2. Restriction-second check (blocked, suspended, or silently frozen)
    if (isRestrictedUser(user)) {
        return {
            allowed: false,
            status: 403,
            code: 'ACTIVITY_RESTRICTED',
            error: SUPPORT_ERROR_MESSAGE
        };
    }

    return { allowed: true, balance, user };
}

function extractAmount(req) {
    const body = req.body || {};
    return body.amount
        ?? body.requiredAmount
        ?? body.plan_amount
        ?? body.totalAmount
        ?? body.total
        ?? body.price
        ?? 0;
}

function checkUserActivityGuard(amountSelector = extractAmount) {
    return async (req, res, next) => {
        try {
            const body = req.body || {};
            let uid = req.user?.uid || body.uid || body.userId || body.senderUid || req.params?.uid;

            const authHeader = req.headers.authorization;
            if (!uid && authHeader && authHeader.startsWith('Bearer ')) {
                const decoded = await admin.auth().verifyIdToken(authHeader.split('Bearer ')[1]);
                req.user = decoded;
                uid = decoded.uid;
            }

            if (!uid) {
                return res.status(401).json({ success: false, error: 'Unauthorized user context.' });
            }

            const requiredAmount = typeof amountSelector === 'function' ? amountSelector(req) : amountSelector;
            const check = await evaluateUserActivityGuard(uid, requiredAmount);

            console.log('[GUARD]', req.method, req.originalUrl, 'uid=', uid, 'allowed=', check.allowed, 'code=', check.code || 'OK');

            if (!check.allowed) {
                return res.status(check.status).json({
                    success: false,
                    code: check.code,
                    error: check.error
                });
            }

            req.userGuard = check;
            return next();
        } catch (err) {
            console.error('User activity guard error:', err.message);
            return res.status(500).json({ success: false, error: SUPPORT_ERROR_MESSAGE });
        }
    };
}

module.exports = {
    SUPPORT_ERROR_MESSAGE,
    isRestrictedUser,
    evaluateUserActivityGuard,
    checkUserActivityGuard,
    extractAmount
};
